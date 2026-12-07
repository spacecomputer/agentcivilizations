// Minimal Firestore REST value decoder: enough for the register's schema.
//
// Maps decode into null-prototype objects with own data properties, so a
// document key such as "__proto__" stays an ordinary key and is hashed
// like any other, instead of silently setting a prototype.

export function decodeFirestore(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(fields)) {
    Object.defineProperty(out, k, { value: decodeValue(v), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function decodeValue(v: unknown): unknown {
  const obj = v as Record<string, unknown>;
  if ("stringValue" in obj) return obj.stringValue;
  if ("integerValue" in obj) return Number(obj.integerValue);
  if ("doubleValue" in obj) return obj.doubleValue;
  if ("booleanValue" in obj) return obj.booleanValue;
  if ("nullValue" in obj) return null;
  if ("timestampValue" in obj) return obj.timestampValue;
  if ("arrayValue" in obj) {
    const arr = (obj.arrayValue as { values?: unknown[] }).values ?? [];
    return arr.map(decodeValue);
  }
  if ("mapValue" in obj) {
    const map = (obj.mapValue as { fields?: Record<string, unknown> }).fields ?? {};
    return decodeFirestore(map);
  }
  return null;
}
