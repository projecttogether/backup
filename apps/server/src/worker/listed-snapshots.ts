import { and, desc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client";
import { runs, settings, sources } from "../db/schema";
import { readSetting, updateSetting, writeSetting } from "../core/settings";
import type { SnapshotInfo } from "../restic/restic";

/*
 * restic prune removes the data that no listed snapshot uses. A bucket that
 * leaves a stored snapshot out of its listing (as an S3 storage did for a
 * few days) makes prune remove that snapshot's data. So the upkeep prunes
 * only while the listing holds every snapshot it knows of: the ones it
 * listed before its last prune, and the ones backups saved since, less the
 * ones it forgot since. Only the upkeep forgets those snapshots (the
 * snapshots in between of a backup in parts, tag `partial:`, are left out).
 */

/** What the upkeep knows of the repository's snapshots (settings key). */
export const LISTED_SNAPSHOTS_KEY = "listed_snapshots";
type ListedSnapshots = {
  repository: string;
  /** When the listing started: snapshots that backups saved after it are known too. */
  at: string;
  snapshots: { id: string; tags: string[] }[];
  /** Snapshots the upkeep forgot since the listing. */
  forgotten: string[];
  /** When the upkeep first found each known snapshot missing from the listing. */
  missingSince: Record<string, string>;
};

/**
 * After this many days, a missing snapshot no longer holds prune back: it
 * was most likely removed outside the app. (Its data stays recoverable
 * from the bucket's earlier versions until the lifecycle rule removes them.)
 */
export const MISSING_SNAPSHOT_WAIT_DAYS = 7;

const SELF = "self";
const sourceOf = (tags: string[]) =>
  tags.find((tag) => tag.startsWith("source:"))?.slice("source:".length) ?? null;

const fresh = (repository: string, at: Date): ListedSnapshots => ({
  repository,
  at: at.toISOString(),
  snapshots: [],
  forgotten: [],
  missingSince: {},
});

/** A new target: only snapshots saved from now on are known (the next upkeep lists the rest). */
export async function startListedSnapshots(db: DbOrTx, repositoryUrl: string): Promise<void> {
  await writeSetting(db, LISTED_SNAPSHOTS_KEY, fresh(repositoryUrl, new Date()));
}

/** Writes the record, unless one of another repository is stored: the target moved meanwhile. */
async function writeRecord(db: DbOrTx, record: ListedSnapshots): Promise<void> {
  await db
    .insert(settings)
    .values({ key: LISTED_SNAPSHOTS_KEY, value: record })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: record, updatedAt: sql`now()` },
      setWhere: sql`${settings.value}->>'repository' = ${record.repository}`,
    });
}

/** Stores a complete listing (taken right before prune); `at`: when the listing started. */
export async function recordListedSnapshots(
  db: DbOrTx,
  repositoryUrl: string,
  at: Date,
  listed: SnapshotInfo[],
): Promise<void> {
  await writeRecord(db, {
    ...fresh(repositoryUrl, at),
    snapshots: listed
      .filter((snapshot) => !snapshot.tags.some((tag) => tag.startsWith("partial:")))
      .map((snapshot) => ({ id: snapshot.id, tags: snapshot.tags })),
  });
}

/** Notes the snapshots the upkeep is about to forget: an upkeep cut short must not miss them later. */
export async function noteForgotten(db: DbOrTx, repositoryUrl: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await updateSetting<ListedSnapshots | null>(db, LISTED_SNAPSHOTS_KEY, (record) =>
    record && record.repository === repositoryUrl
      ? { ...record, forgotten: [...new Set([...record.forgotten, ...ids])] }
      : record,
  );
}

/**
 * Compares the listing with the snapshots the upkeep knows of. `problem`:
 * why prune must wait (the missing snapshots, for admins); `warning`: the
 * snapshots missing for longer than MISSING_SNAPSHOT_WAIT_DAYS, which no
 * longer hold it back. Without a stored listing (the first upkeep), the
 * snapshots saved since the previous upkeep started are the known ones.
 */
export async function compareListedSnapshots(
  db: DbOrTx,
  options: { repositoryUrl: string; upkeepRunId: string; listed: SnapshotInfo[] },
): Promise<{ problem: string | null; warning: string | null }> {
  const now = new Date();
  const stored = await readSetting<ListedSnapshots>(db, LISTED_SNAPSHOTS_KEY);
  let record: ListedSnapshots;
  if (stored?.repository === options.repositoryUrl) record = stored;
  else if (stored) return { problem: null, warning: null };
  else {
    const [previous] = await db
      .select({ startedAt: runs.startedAt })
      .from(runs)
      .where(and(eq(runs.kind, "maintenance"), ne(runs.id, options.upkeepRunId), isNotNull(runs.startedAt)))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    if (!previous?.startedAt) return { problem: null, warning: null };
    record = fresh(options.repositoryUrl, previous.startedAt);
  }

  const known = new Map<string, string | null>();
  for (const snapshot of record.snapshots) known.set(snapshot.id, sourceOf(snapshot.tags));
  const saved = await db
    .select({ id: runs.snapshotId, kind: runs.kind, sourceId: runs.sourceId })
    .from(runs)
    .where(
      and(
        inArray(runs.status, ["succeeded", "warning"]),
        isNotNull(runs.snapshotId),
        gt(runs.finishedAt, new Date(record.at)),
      ),
    );
  for (const run of saved) if (run.id) known.set(run.id, run.kind === SELF ? SELF : run.sourceId);
  for (const id of record.forgotten) known.delete(id);

  const present = new Set(options.listed.map((snapshot) => snapshot.id));
  const missing = [...known].filter(([id]) => !present.has(id));
  const missingSince = Object.fromEntries(
    missing.map(([id]) => [id, record.missingSince[id] ?? now.toISOString()]),
  );
  await writeRecord(db, { ...record, missingSince });
  const cutoff = now.getTime() - MISSING_SNAPSHOT_WAIT_DAYS * 86_400_000;
  const waiting = missing.filter(([id]) => Date.parse(missingSince[id]!) >= cutoff);
  const overdue = missing.length - waiting.length;

  let problem: string | null = null;
  if (waiting.length > 0) {
    const names = new Map(
      (await db.select({ id: sources.id, name: sources.name }).from(sources)).map((row) => [
        row.id,
        row.name,
      ]),
    );
    const labels = waiting.map(
      ([id, source]) =>
        `${id.slice(0, 8)} (${source === SELF ? "this app" : ((source && names.get(source)) ?? "a deleted source")})`,
    );
    const shown = labels.slice(0, 5).join(", ") + (labels.length > 5 ? ` and ${labels.length - 5} more` : "");
    problem =
      `The bucket does not list ${waiting.length} snapshot(s) the app knows of: ${shown}. ` +
      "Prune was skipped, so that no data is removed; the next upkeep checks again";
  }
  const warning =
    overdue > 0
      ? `${overdue} snapshot(s) have been missing from the bucket's listing for more than ${MISSING_SNAPSHOT_WAIT_DAYS} days; they no longer hold prune back`
      : null;
  return { problem, warning };
}
