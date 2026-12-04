import { and, gt, inArray, isNotNull } from "drizzle-orm";
import type { DbOrTx } from "../db/client";
import { runs, sources } from "../db/schema";
import { deleteSetting, readSetting, writeSetting } from "../core/settings";
import type { SnapshotInfo } from "../restic/restic";

/*
 * restic prune removes the data that no listed snapshot uses. A bucket that
 * leaves a stored snapshot out of its listing (as an S3 storage did for a
 * few days) makes prune remove that snapshot's data. So before it removes
 * anything, the upkeep compares the listing with the snapshots it knows of:
 * the ones it listed after its last retention, and the ones backups saved
 * since. Only the upkeep forgets those snapshots (the snapshots in between
 * of a backup in parts, tag `partial:`, are left out). While one is
 * missing, the upkeep removes nothing.
 */

/** The snapshots the last upkeep listed after its retention (settings key). */
export const LISTED_SNAPSHOTS_KEY = "listed_snapshots";
type ListedSnapshots = { repository: string; at: string; snapshots: { id: string; tags: string[] }[] };

/**
 * After this many days without a complete listing, the upkeep removes data
 * again: a snapshot missing that long was most likely removed outside the
 * app. (Its data stays recoverable from the bucket's earlier versions until
 * the lifecycle rule removes them.)
 */
export const MISSING_SNAPSHOTS_WAIT_DAYS = 7;

const SELF = "self";
const sourceOf = (tags: string[]) =>
  tags.find((tag) => tag.startsWith("source:"))?.slice("source:".length) ?? null;

/** Drops the stored listing before the retention forgets anything: the retention makes it stale. */
export async function clearListedSnapshots(db: DbOrTx): Promise<void> {
  await deleteSetting(db, LISTED_SNAPSHOTS_KEY);
}

/** Stores the listing taken after the retention; `at`: when the listing started. */
export async function recordListedSnapshots(
  db: DbOrTx,
  repositoryUrl: string,
  at: Date,
  listed: SnapshotInfo[],
): Promise<void> {
  await writeSetting<ListedSnapshots>(db, LISTED_SNAPSHOTS_KEY, {
    repository: repositoryUrl,
    at: at.toISOString(),
    snapshots: listed
      .filter((snapshot) => !snapshot.tags.some((tag) => tag.startsWith("partial:")))
      .map((snapshot) => ({ id: snapshot.id, tags: snapshot.tags })),
  });
}

/**
 * Why the upkeep must not remove data now: the snapshots the bucket leaves
 * out of its listing, as a message for admins; null when every known
 * snapshot is listed (or nothing is known yet, of this repository, within
 * MISSING_SNAPSHOTS_WAIT_DAYS).
 */
export async function missingSnapshotsProblem(
  db: DbOrTx,
  repositoryUrl: string,
  listed: SnapshotInfo[],
  now = new Date(),
): Promise<string | null> {
  const record = await readSetting<ListedSnapshots>(db, LISTED_SNAPSHOTS_KEY);
  if (!record || record.repository !== repositoryUrl) return null;
  const since = new Date(record.at);
  if (now.getTime() - since.getTime() > MISSING_SNAPSHOTS_WAIT_DAYS * 86_400_000) return null;

  const present = new Set(listed.map((snapshot) => snapshot.id));
  const missing = new Map<string, string | null>();
  for (const snapshot of record.snapshots) {
    if (!present.has(snapshot.id)) missing.set(snapshot.id, sourceOf(snapshot.tags));
  }
  const saved = await db
    .select({ id: runs.snapshotId, kind: runs.kind, sourceId: runs.sourceId })
    .from(runs)
    .where(
      and(
        inArray(runs.status, ["succeeded", "warning"]),
        isNotNull(runs.snapshotId),
        gt(runs.finishedAt, since),
      ),
    );
  for (const run of saved) {
    if (run.id && !present.has(run.id)) missing.set(run.id, run.kind === SELF ? SELF : run.sourceId);
  }
  if (missing.size === 0) return null;

  const names = new Map(
    (await db.select({ id: sources.id, name: sources.name }).from(sources)).map((row) => [row.id, row.name]),
  );
  const labels = [...missing].map(
    ([id, source]) =>
      `${id.slice(0, 8)} (${source === SELF ? "this app" : ((source && names.get(source)) ?? "a deleted source")})`,
  );
  const shown = labels.slice(0, 5).join(", ") + (labels.length > 5 ? ` and ${labels.length - 5} more` : "");
  return (
    `The bucket does not list ${missing.size} snapshot(s) the app knows of: ${shown}. ` +
    "Retention and prune were skipped, so that no data is removed; the next upkeep checks again"
  );
}
