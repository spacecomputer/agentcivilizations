// Nightly backup of the register to a bucket, kept for a year.
//
// Until 2026-12-06 there was none: point-in-time recovery was off, no backup
// schedule existed, and the whole hash chain lived only in Firestore.
//
// WHAT IS LEFT OUT, AND WHY. The planned hack ledger will hold some text
// (victim names, quotations) in `ledgerReveals`, deliberately outside the
// hash so that it can be deleted on a legal request. A year of backups that
// included it would quietly turn "deleted" into "deleted in a year". So this
// export names collections one by one and leaves that store out. Everything
// the chain proves is in the export; the removable text is not.
//
// Firestore treats an EMPTY list of collection ids as "export everything".
// A bug that produced an empty list would therefore have copied exactly the
// store that is meant to stay out, so `pickCollections` refuses to return one.

export const BACKUP_BUCKET = "agent-civilizations-firestore-backups";
export const BACKUP_KEEP_DAYS = 365;

/** Collections that are never copied into a backup, by exact name. */
export const BACKUP_EXCLUDED: readonly string[] = ["ledgerReveals"];

/** The only collections of the hack ledger namespace that a backup may include. */
export const BACKUP_LEDGER_ALLOWED: readonly string[] = ["ledger", "ledgerHead", "ledgerCheckpoints", "ledgerRuns"];

/**
 * Names that are out by pattern, so a future staging, draft or mistyped
 * collection holding cleartext is not exported by default:
 *   - anything with "reveal" in it, any case;
 *   - anything in the ledger (or hack) namespace that is not on the allow-list above.
 */
export function isExcludedFromBackup(name: string, excluded: readonly string[] = BACKUP_EXCLUDED): boolean {
  if (excluded.includes(name)) return true;
  if (/reveal/i.test(name)) return true;
  if (/^(ledger|hack)/i.test(name) && !BACKUP_LEDGER_ALLOWED.includes(name)) return true;
  return false;
}

/**
 * The collections to export: every top-level collection except those that
 * must stay out. Throws rather than return an empty list.
 */
export function pickCollections(all: readonly string[], excluded: readonly string[] = BACKUP_EXCLUDED): string[] {
  const out = all.filter((c) => !isExcludedFromBackup(c, excluded)).sort();
  if (out.length === 0) {
    throw new Error("backup: no collections to export; refusing to send an empty list (it means 'everything')");
  }
  return out;
}

/** gs:// prefix for one day's export. */
export function backupPrefix(day: string, bucket: string = BACKUP_BUCKET): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`backup: bad day ${day}`);
  return `gs://${bucket}/${day}`;
}

export interface BackupResult {
  day: string;
  prefix: string;
  collections: string[];
  excluded: string[];
  operation: string | null;
}

/**
 * Start an export of today's data, wait for it, and record that it happened
 * in `backups/last` (private: the rules deny reads of unlisted collections).
 */
export async function runBackup(now: Date = new Date()): Promise<BackupResult> {
  const [{ getFirestore }, gcf] = await Promise.all([
    import("firebase-admin/firestore"),
    import("@google-cloud/firestore"),
  ]);
  // A CommonJS package loaded from ESM: the named export is not always
  // detected, so fall back to the default export's property.
  const v1 = gcf.v1 ?? (gcf as unknown as { default: typeof gcf }).default?.v1;
  if (!v1) throw new Error("backup: @google-cloud/firestore has no v1 admin client");
  const db = getFirestore();
  const project = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!project) throw new Error("backup: no project id in the environment");

  const day = now.toISOString().slice(0, 10);
  const collections = pickCollections((await db.listCollections()).map((c) => c.id));
  const prefix = backupPrefix(day);

  const admin = new v1.FirestoreAdminClient();
  const [operation] = await admin.exportDocuments({
    name: admin.databasePath(project, "(default)"),
    outputUriPrefix: prefix,
    collectionIds: collections,
  });
  await operation.promise();

  const result: BackupResult = {
    day,
    prefix,
    collections,
    excluded: [...BACKUP_EXCLUDED],
    operation: operation.name ?? null,
  };
  await db.collection("backups").doc("last").set({ ...result, finishedAt: new Date().toISOString() });
  return result;
}
