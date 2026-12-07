// A small in-memory stand-in for the Firestore Admin API, enough for
// functions/src/ledger.ts: doc get/create/set/update/delete, queries with
// where/orderBy/limit, and transactions with optimistic concurrency.
//
// Transactions behave like Firestore's: every document and query read is
// remembered, a commit fails with ABORTED (code 10) if any of them changed
// since it was read, and runTransaction then re-runs the callback. Reads
// after a write throw, as they do on the real thing. `create` on an existing
// doc fails with code 6 (ALREADY_EXISTS). Every access is logged in `db.log`
// so a test can prove which collections were (not) touched.

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function fakeFirestore() {
  const colls = new Map(); // name -> Map(id -> {data, version})
  const collVersion = new Map(); // name -> counter, bumped on any write
  const log = []; // {op, coll, id?}
  let tick = 0; // every write gets a fresh version, so delete+recreate is never mistaken for no change
  const db = { log };

  const coll = (name) => {
    if (!colls.has(name)) colls.set(name, new Map());
    return colls.get(name);
  };
  const bump = (name) => collVersion.set(name, (collVersion.get(name) ?? 0) + 1);
  const ver = (name, id) => coll(name).get(id)?.version ?? 0;
  const err = (code, message) => Object.assign(new Error(message), { code });

  const snap = (name, id) => {
    const e = coll(name).get(id);
    return {
      id,
      exists: Boolean(e),
      data: () => (e ? clone(e.data) : undefined),
      ref: docRef(name, id),
    };
  };

  function applyWrites(writes) {
    // validate everything, then apply: a commit is atomic
    const seen = new Set();
    for (const w of writes) {
      const key = `${w.coll}/${w.id}`;
      const exists = coll(w.coll).has(w.id) || (seen.has(key) && w.op !== "delete");
      if (w.op === "create" && exists) throw err(6, `ALREADY_EXISTS: ${key}`);
      if (w.op === "update" && !exists) throw err(5, `NOT_FOUND: ${key}`);
      if (w.op !== "delete") seen.add(key);
    }
    for (const w of writes) {
      const c = coll(w.coll);
      if (w.op === "delete") c.delete(w.id);
      else if (w.op === "update") {
        const cur = c.get(w.id);
        c.set(w.id, { data: { ...cur.data, ...clone(w.data) }, version: ++tick });
      } else c.set(w.id, { data: clone(w.data), version: ++tick });
      bump(w.coll);
      log.push({ op: `write:${w.op}`, coll: w.coll, id: w.id });
    }
  }

  function docRef(name, id) {
    return {
      id,
      path: `${name}/${id}`,
      kind: "doc",
      get: async () => {
        log.push({ op: "get", coll: name, id });
        return snap(name, id);
      },
      create: async (data) => applyWrites([{ op: "create", coll: name, id, data }]),
      set: async (data) => applyWrites([{ op: "set", coll: name, id, data }]),
      update: async (data) => applyWrites([{ op: "update", coll: name, id, data }]),
      delete: async () => applyWrites([{ op: "delete", coll: name, id }]),
    };
  }

  function query(name, filters = [], orders = [], lim = null) {
    const run = () => {
      let docs = [...coll(name).entries()].map(([id, e]) => ({ id, data: e.data }));
      for (const f of filters) {
        docs = docs.filter(({ id, data }) => {
          const v = f.field === "__name__" ? id : data[f.field];
          if (v === undefined) return false;
          switch (f.op) {
            case "==": return v === f.value;
            case "!=": return v !== f.value;
            case "<": return v < f.value;
            case "<=": return v <= f.value;
            case ">": return v > f.value;
            case ">=": return v >= f.value;
            default: throw new Error(`fake: operator ${f.op}`);
          }
        });
      }
      // Firestore needs the first orderBy field to match an inequality field;
      // enforce it so a query that would fail in production fails here.
      const ineq = filters.filter((f) => ["<", "<=", ">", ">=", "!="].includes(f.op)).map((f) => f.field);
      if (new Set(ineq).size > 1) throw new Error("fake: inequality filters on more than one field");
      if (ineq.length && orders.length && orders[0].field !== ineq[0]) {
        throw new Error("fake: first orderBy must be the inequality field");
      }
      for (let i = orders.length - 1; i >= 0; i--) {
        const o = orders[i];
        docs.sort((x, y) => cmp(x.data[o.field], y.data[o.field]) * (o.dir === "desc" ? -1 : 1));
      }
      if (!orders.length && ineq.length) docs.sort((x, y) => cmp(x.data[ineq[0]], y.data[ineq[0]]));
      if (lim !== null) docs = docs.slice(0, lim);
      return docs.map((d) => ({ id: d.id, exists: true, data: () => clone(d.data), ref: docRef(name, d.id) }));
    };
    const q = {
      kind: "query",
      coll: name,
      where: (field, op, value) => query(name, [...filters, { field, op, value }], orders, lim),
      orderBy: (field, dir = "asc") => query(name, filters, [...orders, { field, dir }], lim),
      limit: (n) => query(name, filters, orders, n),
      get: async () => {
        log.push({ op: "query", coll: name });
        const docs = run();
        return { empty: docs.length === 0, size: docs.length, docs };
      },
      _run: run,
    };
    return q;
  }

  db.collection = (name) => ({ ...query(name), doc: (id) => docRef(name, id), id: name });

  db.runTransaction = async (fn, opts = {}) => {
    const maxAttempts = opts.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      const reads = []; // {coll, id, version} or {coll, cv}
      const writes = [];
      const txn = {
        get: async (target) => {
          if (writes.length) throw new Error("Firestore transactions require all reads to be executed before all writes.");
          // yield so concurrent transactions interleave their reads
          await new Promise((r) => setImmediate(r));
          if (target.kind === "doc") {
            log.push({ op: "txn.get", coll: target.path.split("/")[0], id: target.id });
            const [name] = target.path.split("/");
            reads.push({ coll: name, id: target.id, version: ver(name, target.id) });
            return snap(name, target.id);
          }
          log.push({ op: "txn.query", coll: target.coll });
          reads.push({ coll: target.coll, cv: collVersion.get(target.coll) ?? 0 });
          const docs = target._run();
          return { empty: docs.length === 0, size: docs.length, docs };
        },
        create: (ref, data) => { writes.push({ op: "create", coll: ref.path.split("/")[0], id: ref.id, data }); return txn; },
        set: (ref, data) => { writes.push({ op: "set", coll: ref.path.split("/")[0], id: ref.id, data }); return txn; },
        update: (ref, data) => { writes.push({ op: "update", coll: ref.path.split("/")[0], id: ref.id, data }); return txn; },
        delete: (ref) => { writes.push({ op: "delete", coll: ref.path.split("/")[0], id: ref.id }); return txn; },
      };
      const result = await fn(txn);
      // commit: synchronous, so nothing can interleave between check and apply
      const stale = reads.some((r) => (r.cv !== undefined ? (collVersion.get(r.coll) ?? 0) !== r.cv : ver(r.coll, r.id) !== r.version));
      if (stale) {
        if (attempt >= maxAttempts) throw err(10, "ABORTED: too much contention");
        continue;
      }
      applyWrites(writes);
      return result;
    }
  };

  /** Direct seeding for tests (bypasses the log). */
  db._seed = (name, id, data) => { coll(name).set(id, { data: clone(data), version: ++tick }); bump(name); };
  db._dump = (name) => [...coll(name).entries()].map(([id, e]) => ({ id, ...clone(e.data) }));
  db._count = (name) => coll(name).size;
  db._touched = () => [...new Set(log.map((l) => l.coll))];
  return db;
}
