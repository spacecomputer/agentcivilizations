// checkMintable: one failing fixture per violation code, ok fixtures clean.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  VIOLATION_CODES,
  checkMintable,
  assertMintable,
  MintViolationError,
  isPersonLikeName,
  wordCount,
  MAX_QUOTE_WORDS,
  SUBJECT_NAME_RE,
  foldSubjectName,
  foldForMatch,
  subjectSkeleton,
  SUBJECT_SEED,
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "__fixtures__/ledger");
const load = (dir) =>
  readdirSync(resolve(ROOT, dir)).map((f) => ({ file: f, ...JSON.parse(readFileSync(resolve(ROOT, dir, f), "utf8")) }));
const policy = JSON.parse(readFileSync(resolve(ROOT, "test-policy.json"), "utf8"));
const run = (f, extra = {}) => checkMintable(f.kind, f.record, f.reveals, { ...f.request, policy, ...extra });
const codes = (vs) => [...new Set(vs.map((v) => v.code))].sort();
const okHack = () => structuredClone(load("ok").find((f) => f.kind === "hack"));
const okClaim = () => structuredClone(load("ok").find((f) => f.kind === "claim"));

test("every ok fixture is clean", () => {
  const oks = load("ok");
  assert.equal(oks.length, 7);
  for (const f of oks) assert.deepEqual(run(f), [], f.file);
});

test("every violation code has a failing fixture, and it fails with exactly that code", () => {
  const bads = load("bad");
  const covered = new Set();
  for (const f of bads) {
    assert.deepEqual(codes(run(f)), [...new Set(f.expect)].sort(), f.file);
    for (const c of f.expect) covered.add(c);
    if (!f.extra) assert.equal(f.file, `${f.expect[0]}.json`, "fixtures are named for their code");
  }
  for (const code of VIOLATION_CODES) assert.ok(covered.has(code), `no failing fixture for ${code}`);
});

test("the briefed codes are all present", () => {
  for (const c of [
    "unknown-field", "untyped-string", "bad-commitment", "unknown-source", "restricted-use",
    "licence-mismatch", "quote-too-long", "float-number", "source-host-mismatch",
    "missing-origin", "title-not-allowed", "attribution-not-emitted", "person-like-subject-name",
  ]) assert.ok(VIOLATION_CODES.includes(c), c);
});

test("assertMintable throws with the violations; a clean record does not", () => {
  const bad = load("bad").find((f) => f.file === "unknown-field.json");
  assert.throws(
    () => assertMintable(bad.kind, bad.record, bad.reveals, { ...bad.request, policy }),
    (e) => e instanceof MintViolationError && e.violations[0].code === "unknown-field",
  );
  const ok = okHack();
  assert.doesNotThrow(() => assertMintable(ok.kind, ok.record, ok.reveals, { ...ok.request, policy }));
});

test("missing-origin: a field must be listed in provenance or declared own, never both", () => {
  const f = okHack();
  f.request.own = [];
  assert.deepEqual(
    run(f).filter((v) => v.code === "missing-origin").map((v) => v.path).sort(),
    ["/campaignAnchors", "/country", "/firstDisclosedAt", "/inclusionBasis", "/occurred", "/sector", "/summaryC", "/titleC", "/victimClass"],
  );
  const g = okHack();
  g.request.own.push("/titleC");
  assert.deepEqual(run(g), [], "declaring an own field twice is harmless");
  const h = okHack();
  h.request.own = [...h.request.own, "/hackType"];
  assert.deepEqual(codes(run(h)), ["unknown-field"], "hackType is not a sourceable field");
});

test("a quote may be listed only for a quotation field, and a value not for one", () => {
  const f = okHack();
  f.record.provenance = [{ field: "/sector", sourceId: "example-press", use: "quote", licence: "all-rights-reserved" }];
  f.request.own = f.request.own.filter((x) => x !== "/sector").concat("/victimC");
  assert.ok(codes(run(f)).includes("restricted-use"));
});

test("restricted-use: excluded, link-only, unchecked, and document-as-database sources", () => {
  const mk = (sourceId, licence, use = "open-db-value") => {
    const f = okHack();
    f.record.provenance = [{ field: "/victimC", sourceId, use, licence }];
    return f;
  };
  assert.deepEqual(codes(run(mk("example-closed", "all-rights-reserved"))), ["restricted-use"]);
  assert.deepEqual(codes(run(mk("example-linkonly", "CC-BY-NC-4.0"))), ["restricted-use"]);
  assert.deepEqual(codes(run(mk("example-unchecked", "CC-BY-4.0"))), ["restricted-use"]);
  assert.deepEqual(codes(run(mk("example-gov", "US-PD"))), ["restricted-use"], "a document gives quotes, not database values");
  assert.deepEqual(run(mk("example-attrdb-emitted", "CC-BY-4.0")), [], "once attribution is emitted the value is allowed");
});

test("licence-mismatch compares against the policy row, not against a default", () => {
  const f = okHack();
  f.record.provenance[0].licence = "CC0-1.0";
  assert.deepEqual(run(f), [], "matches example-opendb");
  f.record.provenance[0].licence = "MIT";
  assert.deepEqual(codes(run(f)), ["licence-mismatch"]);
});

test("title-not-allowed: via provenance on /titleC and via a sourcesC title", () => {
  const f = okHack();
  f.record.provenance.push({ field: "/titleC", sourceId: "example-press", use: "open-db-value", licence: "all-rights-reserved" });
  f.request.own = f.request.own.filter((x) => x !== "/titleC");
  assert.ok(codes(run(f)).includes("title-not-allowed"));
  const g = okHack();
  g.reveals[3].value[0].title = "A title from an allowed source";
  assert.deepEqual(run(g), [], "example-gov allows titles");
});

test("source-host-mismatch: wrong host, subdomain ok, http refused, junk refused", () => {
  const set = (url) => {
    const f = okHack();
    f.reveals[3].value[0].url = url;
    return codes(run(f));
  };
  assert.deepEqual(set("https://deep.gov.example.com/x"), []);
  assert.deepEqual(set("http://gov.example.com/x"), ["source-host-mismatch"]);
  assert.deepEqual(set("https://gov.example.com.evil.example.net/x"), ["source-host-mismatch"]);
  const f = okHack();
  f.reveals[3].value[0].url = "not a url";
  assert.ok(codes(run(f)).length > 0);
});

test("quote-too-long: 25 words pass, 26 fail, CJK counts per character", () => {
  assert.equal(MAX_QUOTE_WORDS, 25);
  const q = (n) => Array.from({ length: n }, (_, i) => "w" + i).join(" ");
  const mk = (text) => {
    const f = okClaim();
    f.reveals[0].value = text;
    return codes(run(f));
  };
  assert.deepEqual(mk(q(25)), []);
  assert.deepEqual(mk(q(26)), ["quote-too-long"]);
  assert.equal(wordCount("one  two\nthree"), 3);
  assert.equal(wordCount("日本語のテキスト"), 8);
  assert.deepEqual(mk("字".repeat(26)), ["quote-too-long"]);
  assert.equal(wordCount(""), 0);
});

test("a dispute statement may run to 300 words, not more", () => {
  const f = structuredClone(load("ok").find((x) => x.kind === "dispute"));
  const q = (n) => Array.from({ length: n }, (_, i) => "w" + i).join(" ");
  f.reveals[0].value = q(300);
  assert.deepEqual(run(f), []);
  f.reveals[0].value = q(301);
  assert.deepEqual(codes(run(f)), ["quote-too-long"]);
});

test("bad-commitment: missing, duplicate, mismatched, stray and unrecomputable reveals", () => {
  const drop = okHack();
  drop.reveals = drop.reveals.filter((r) => r.fieldPath !== "/summaryC");
  assert.deepEqual(codes(run(drop)), ["bad-commitment"]);
  const dup = okHack();
  dup.reveals.push(structuredClone(dup.reveals[0]));
  assert.deepEqual(codes(run(dup)), ["bad-commitment"]);
  const other = okHack();
  other.reveals[0].recordId = "hk_01JZZZZZZZZZZZZZZZZZZZZZ99";
  assert.deepEqual(codes(run(other)), ["bad-commitment"]);
  const stray = okHack();
  stray.reveals.push({ ...stray.reveals[0], fieldPath: "/sector" });
  assert.deepEqual(codes(run(stray)), ["bad-commitment"]);
  const calls = [];
  const ok = okHack();
  assert.deepEqual(run(ok, { verifyReveal: (r) => (calls.push(r.fieldPath), true) }), []);
  assert.deepEqual(calls.sort(), ["/sourcesC", "/summaryC", "/titleC", "/victimC"]);
  assert.deepEqual(codes(run(okHack(), { verifyReveal: () => false })), ["bad-commitment"]);
  const bad = okHack();
  bad.reveals[2].value = { name: "Example Corp", unexpected: "x" };
  assert.deepEqual(codes(run(bad)), ["bad-commitment"], "malformed cleartext");
  const nfd = okHack();
  nfd.reveals[0].value = "Café";
  assert.deepEqual(codes(run(nfd)), ["bad-commitment"], "cleartext must be NFC");
});

test("withdrawal and subject records need no reveals", () => {
  for (const kind of ["withdrawal", "subject", "retraction", "charter"]) {
    const f = load("ok").find((x) => x.kind === kind);
    assert.deepEqual(run(f), [], kind);
  }
});

test("unknown-source: provenance, sourcesC, basis, and a quote whose source is not revealed", () => {
  const basis = okHack();
  basis.record.inclusionBasis[0].sourceIndex = 5;
  assert.deepEqual(codes(run(basis)), ["unknown-source"]);
  const other = okHack();
  other.record.inclusionBasis[0].sourceId = "example-press";
  assert.deepEqual(codes(run(other)), ["unknown-source"], "index 0 is example-gov, not example-press");
  const ref = okHack();
  ref.reveals[3].value[0].sourceId = "nobody";
  assert.ok(codes(run(ref)).includes("unknown-source"));
  const q = okClaim();
  q.reveals[1].value[0].sourceId = "example-gov";
  q.reveals[1].value[0].url = "https://gov.example.com/x";
  assert.deepEqual(codes(run(q)), ["unknown-source"], "the quoted source must be among the sources");
});

test("person-like names: case-insensitive, shape-based, every script", () => {
  const yes = [
    "Jane Example", "Dr Example", "J. Example", "Mary Ann Example", "someone@example.com", "A. B. Example",
    "john smith", "JOHN SMITH", "Mary McDonald", "Anna de la Cruz", "Dr. who", "a@b", "mr smith",
    "山田 太郎", "김 민수", "محمد علي", "דוד כהן", "राम शर्मा", "สมชาย ใจดี", "Иван Петров", "José Ángel Núñez",
  ];
  for (const n of yes) assert.ok(isPersonLikeName(n), n);
  const no = [
    "GPT-4", "Claude Code", "Fancy Bear", "Anthropic", "APT28", "Example Corp", "Fictional Model One", "Example Labs",
    "Fictional Motors", "Example Agent Harness", "Example", "fictional model", "Storm Example Team", "Claude 3.5 Sonnet",
    "Node.js", "C++", "GPT-4o", "Google DeepMind", "Hugging Face", "山田太郎",
  ];
  for (const n of no) assert.ok(!isPersonLikeName(n), n);
});

test("person-like names are denied until the owner confirms, for subjects and victims", () => {
  const s = structuredClone(load("bad").find((f) => f.file === "person-like-subject-name.json"));
  assert.deepEqual(codes(run(s)), ["person-like-subject-name"]);
  assert.deepEqual(run(s, { confirmNotPerson: true }), []);
  assert.deepEqual(codes(run(s, { confirmNotPerson: true, confirmSubject: "someone else" })), ["unvetted-subject-name"]);
  const v = okHack();
  v.reveals[2].value = { name: "Jane Example" };
  assert.deepEqual(codes(run(v)), ["person-like-subject-name"]);
  assert.deepEqual(run(v, { confirmNotPerson: true }), []);
});

test("a subject needs confirmSubject == the folded name unless it is on the seed list or the allowlist", () => {
  const s = structuredClone(load("bad").find((f) => f.file === "unvetted-subject-name.json"));
  s.request = {};
  assert.deepEqual(codes(run(s)), ["unvetted-subject-name"], "no confirmation");
  assert.deepEqual(codes(run(s, { confirmSubject: "something else" })), ["unvetted-subject-name"], "wrong name");
  assert.deepEqual(codes(run(s, { confirmSubject: "Fictional Deployer Inc" })), ["unvetted-subject-name"], "not the folded form");
  assert.deepEqual(run(s, { confirmSubject: "fictional deployer inc" }), []);
  assert.deepEqual(run(s, { confirmNotVictim: true }).length, 1, "the old boolean approves nothing");
  assert.deepEqual(run(s, { subjectAllowlist: ["fictional  DEPLOYER inc"] }), [], "allowlist compares folded names");
  assert.deepEqual(codes(run(s, { subjectAllowlist: ["Other Name"] })), ["unvetted-subject-name"]);
  // Models are not exempt any more.
  const m = structuredClone(s);
  m.record.subjectKind = "model";
  assert.deepEqual(codes(run(m)), ["unvetted-subject-name"]);
  assert.deepEqual(run(m, { confirmSubject: "fictional deployer inc" }), []);
  // A seed name passes with no flags, whatever its case or spacing.
  for (const name of ["Claude Code", "anthropic", "GPT-4o", "UK AI Security  Institute"]) {
    const t = structuredClone(s);
    t.record.name = name.replace("  ", " ");
    assert.deepEqual(run(t), [], name);
  }
});

test("subject names: no trailing or doubled space; look-alikes fold together", () => {
  assert.ok(SUBJECT_NAME_RE.test("Fictional Model"));
  assert.ok(SUBJECT_NAME_RE.test("A"));
  for (const n of ["Fictional Model ", " Fictional Model", "Fictional  Model", ""]) assert.ok(!SUBJECT_NAME_RE.test(n), JSON.stringify(n));
  assert.equal(foldSubjectName("Fictional  MODEL"), foldSubjectName("fictional model"));
  assert.equal(foldSubjectName("Ｆictional Model"), foldSubjectName("Fictional Model"), "NFKC");
});

test("SUBJECT_NAME_RE: no URLs or handles; real product names pass", () => {
  for (const n of ["https://t.me/x", "a/b", "x: y", "x:y", "Fictional Model ", " Fictional", "a  b", "a b ", "AI/ML Toolkit", "@someone"]) {
    assert.ok(!SUBJECT_NAME_RE.test(n), JSON.stringify(n));
  }
  for (const n of ["Node.js", "C++", "GPT-4o", "Claude 3.5 Sonnet", "O'Neil Group", "Llama (3)"]) assert.ok(SUBJECT_NAME_RE.test(n), n);
  assert.ok(SUBJECT_NAME_RE.test("x".repeat(60)));
  assert.ok(!SUBJECT_NAME_RE.test("x".repeat(61)));
});

test("matching: diacritics fold, the skeleton ignores everything but letters and digits", () => {
  assert.equal(foldForMatch("Café  Système"), "cafe systeme");
  assert.equal(subjectSkeleton("Claude-Code"), subjectSkeleton("claude code"));
  assert.equal(subjectSkeleton("GPT-4o"), "gpt4o");
  assert.notEqual(subjectSkeleton("GPT-4"), subjectSkeleton("GPT-40"));
});

test("the seed list: every entry matches the regex, is not person-like and is unique by skeleton", () => {
  assert.ok(SUBJECT_SEED.length >= 40 && SUBJECT_SEED.length <= 60, `${SUBJECT_SEED.length} entries`);
  const seen = new Map();
  for (const n of SUBJECT_SEED) {
    assert.ok(SUBJECT_NAME_RE.test(n), `regex: ${n}`);
    assert.equal(n, n.normalize("NFC"), `NFC: ${n}`);
    assert.ok(!isPersonLikeName(n), `person-like: ${n}`);
    const k = subjectSkeleton(n);
    assert.ok(!seen.has(k), `${n} duplicates ${seen.get(k)}`);
    seen.set(k, n);
  }
});

test("violation details never carry a revealed value or a source host", () => {
  const f = okHack();
  const src = f.reveals.find((r) => r.fieldPath === "/sourcesC");
  src.value[0].url = "https://www.victim-secret-host.example/x";
  const vs = run(f);
  assert.ok(vs.some((v) => v.code === "source-host-mismatch"));
  assert.ok(!JSON.stringify(vs).includes("victim-secret-host"));
});

test("a record whose kind does not match, or that is not an object, is refused", () => {
  const f = okHack();
  assert.ok(checkMintable("claim", f.record, f.reveals, { policy }).length > 0);
  assert.deepEqual(codes(checkMintable("hack", null, [])), ["unknown-field"]);
  assert.deepEqual(codes(checkMintable("nonsense", {}, [])), ["unknown-field"]);
});

test("the default source policy is used when none is injected", () => {
  const f = okHack();
  f.record.provenance = [{ field: "/victimC", sourceId: "defillama-hacks", use: "open-db-value", licence: "all-rights-reserved" }];
  f.reveals[3].value = [{ sourceId: "us-gov", url: "https://www.justice.gov/fictional-release" }];
  f.record.inclusionBasis[0].sourceId = "us-gov";
  const vs = checkMintable(f.kind, f.record, f.reveals, { own: f.request.own });
  assert.deepEqual(codes(vs), ["restricted-use"]);
  f.record.provenance = [{ field: "/victimC", sourceId: "hibp-breaches", use: "open-db-value", licence: "CC-BY-4.0" }];
  assert.deepEqual(codes(checkMintable(f.kind, f.record, f.reveals, { own: f.request.own })), ["attribution-not-emitted"]);
  f.record.provenance = [{ field: "/victimC", sourceId: "mitre-attack", use: "open-db-value", licence: "MITRE-ATTACK-ToU" }];
  assert.deepEqual(
    codes(checkMintable(f.kind, f.record, f.reveals, { own: f.request.own })),
    ["attribution-not-emitted", "restricted-use"],
    "link-only and its NOTICE is not shipped",
  );
  f.record.provenance = [{ field: "/victimC", sourceId: "wikidata", use: "open-db-value", licence: "CC0-1.0" }];
  assert.deepEqual(checkMintable(f.kind, f.record, f.reveals, { own: f.request.own }), []);
});
