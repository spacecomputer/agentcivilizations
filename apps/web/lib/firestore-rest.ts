// Firestore's public REST endpoints, spoken to with fetch and no SDK, the
// same read-open surface the standalone verifier uses. A reader's browser
// and the verifier therefore see the same bytes.

export function decodeValue(v: unknown): unknown {
  const o = v as Record<string, unknown>;
  if ("stringValue" in o) return o.stringValue;
  if ("integerValue" in o) return Number(o.integerValue);
  if ("doubleValue" in o) return o.doubleValue;
  if ("booleanValue" in o) return o.booleanValue;
  if ("nullValue" in o) return null;
  if ("timestampValue" in o) return o.timestampValue;
  if ("arrayValue" in o) {
    return ((o.arrayValue as { values?: unknown[] }).values ?? []).map(decodeValue);
  }
  if ("mapValue" in o) {
    return decodeFields((o.mapValue as { fields?: Record<string, unknown> }).fields ?? {});
  }
  return null;
}

export function decodeFields(f: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) out[k] = decodeValue(v);
  return out;
}

const PROD =
  "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents";

/**
 * Where the browser reads. A page served from localhost with no production
 * key baked in reads the emulator, matching lib/firebase.ts; FIRESTORE_BASE
 * style overrides are for tests.
 */
export function restBase(): string {
  const override = process.env.NEXT_PUBLIC_FIRESTORE_BASE;
  if (override) return override;
  if (
    typeof window !== "undefined" &&
    window.location.hostname === "localhost" &&
    !process.env.NEXT_PUBLIC_FIREBASE_API_KEY
  ) {
    return "http://localhost:8080/v1/projects/agent-civilizations/databases/(default)/documents";
  }
  return PROD;
}
