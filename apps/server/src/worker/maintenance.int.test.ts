import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AwsClient } from "aws4fetch";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/client";
import { runs } from "../db/schema";
import { resetConfigForTests } from "../config";
import { readSetting, writeSetting } from "../core/settings";
import {
  backupCommandOutput,
  checkRepository,
  prune,
  runRestic,
  sourceTag,
  type Repository,
} from "../restic/restic";
import { openRepository } from "../target/target";
import { createUser, request, resetDatabase, setUpTarget, TEST_S3 } from "../test/helpers";
import { executeNext } from "./execute";
import { LISTED_SNAPSHOTS_KEY } from "./listed-snapshots";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/*
 * A bucket that leaves stored files out of its listing for a while: the
 * files are hidden here by deleting them (a delete marker in the versioned
 * test bucket) and put back later with their content.
 */
const s3 = new AwsClient({
  accessKeyId: TEST_S3.accessKeyId,
  secretAccessKey: TEST_S3.secretAccessKey,
  service: "s3",
  region: TEST_S3.region,
});
const objectUrl = (key: string) => `${TEST_S3.endpoint}/${TEST_S3.bucket}/${key}`;

async function put(key: string, content: Uint8Array) {
  const response = await s3.fetch(objectUrl(key), {
    method: "PUT",
    body: content,
    headers: { "Content-MD5": createHash("md5").update(content).digest("base64") },
  });
  expect(response.status).toBe(200);
}

/** Hides a file; returns how to show it again. */
async function hide(key: string): Promise<() => Promise<void>> {
  const response = await s3.fetch(objectUrl(key));
  expect(response.status).toBe(200);
  const content = new Uint8Array(await response.arrayBuffer());
  const deleted = await s3.fetch(objectUrl(key), { method: "DELETE" });
  expect(deleted.status).toBe(204);
  return () => put(key, content);
}

async function list(repository: Repository, type: "packs" | "index" | "snapshots") {
  const result = await runRestic(repository, ["list", type, "--no-lock"]);
  expect(result.code).toBe(0);
  return result.stdout.split("\n").filter(Boolean).sort();
}

const RANDOM_DATA = ["sh", "-c", "head -c 300000 /dev/urandom"];

async function runUpkeep(admin: { id: string }) {
  const started = await request("POST", "/api/v1/maintenance/run", { userId: admin.id, body: {} });
  expect(started.status).toBe(202);
  expect(await executeNext(getDb())).toBe(true); // this app's own backup
  expect(await executeNext(getDb())).toBe(true); // the upkeep
  const done = await getDb().select().from(runs).where(eq(runs.kind, "maintenance"));
  return done.find((run) => run.id === started.body.id)!;
}

describe("the upkeep", () => {
  beforeAll(async () => {
    // pg_dump's stand-in writes new data each time, so each backup of this app gets pack files of its own.
    const directory = await mkdtemp(path.join(os.tmpdir(), "backup-pgdump-"));
    const script = path.join(directory, "pg_dump");
    await writeFile(script, "#!/bin/sh\nhead -c 300000 /dev/urandom\n");
    await chmod(script, 0o755);
    process.env.PG_DUMP_BINARY = script;
    resetConfigForTests();
  });
  afterAll(() => {
    delete process.env.PG_DUMP_BINARY;
    resetConfigForTests();
  });
  beforeEach(resetDatabase);

  it("puts back pack files that a prune removed while the bucket did not list their snapshot", async () => {
    const admin = await createUser();
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    await backupCommandOutput(repository, {
      tag: sourceTag(randomUUID()),
      filename: "data.bin",
      command: RANDOM_DATA,
    });
    const packs = await list(repository, "packs");
    expect(packs.length).toBeGreaterThan(0);

    // The bucket leaves the snapshot and its index out of its listing: prune removes the packs.
    const [snapshot] = await list(repository, "snapshots");
    const [index] = await list(repository, "index");
    const showSnapshot = await hide(`${prefix}/snapshots/${snapshot}`);
    const showIndex = await hide(`${prefix}/index/${index}`);
    await prune(repository);
    expect(await list(repository, "packs")).toEqual([]);
    // Then it lists them again: the index names packs that are gone.
    await showSnapshot();
    await showIndex();
    const damaged = await checkRepository(repository);
    expect(damaged.ok).toBe(false);
    expect(damaged.missingPacks.sort()).toEqual(packs);

    const upkeep = await runUpkeep(admin);
    expect(upkeep.error).toBeNull();
    expect(upkeep.status).toBe("warning");
    expect(upkeep.warnings).toContain(
      `Put back ${packs.length} lost data file(s) from the bucket's earlier versions`,
    );
    expect(upkeep.log.join("\n")).toMatch(/data file\(s\) are missing: putting them back/);
    const target = await request("GET", "/api/v1/target", { userId: admin.id });
    expect(target.body.lastCheck).toMatchObject({ ok: true });
    // Every byte of the snapshot can be read again.
    const verified = await runRestic(repository, ["check", "--read-data", "--no-lock"]);
    expect(verified.stderr).toBe("");
    expect(verified.code).toBe(0);
  });

  it("removes no data while the bucket does not list a snapshot a backup saved", async () => {
    const admin = await createUser();
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    const first = await runUpkeep(admin);
    expect(first.status).toBe("succeeded");
    expect(
      (await readSetting<{ snapshots: unknown[] }>(getDb(), LISTED_SNAPSHOTS_KEY))?.snapshots,
    ).toHaveLength(1);

    // A backup saves a snapshot that the bucket then leaves out of its listing.
    await request("POST", "/api/v1/maintenance/run", { userId: admin.id, body: {} });
    expect(await executeNext(getDb())).toBe(true);
    const [saved] = await getDb()
      .select()
      .from(runs)
      .where(eq(runs.kind, "self"))
      .orderBy(runs.queuedAt)
      .offset(1);
    expect(saved!.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    const packs = await list(repository, "packs");
    const showSnapshot = await hide(`${prefix}/snapshots/${saved!.snapshotId}`);

    expect(await executeNext(getDb())).toBe(true);
    const [blocked] = await getDb()
      .select()
      .from(runs)
      .where(eq(runs.kind, "maintenance"))
      .orderBy(runs.queuedAt)
      .offset(1);
    expect(blocked!.status).toBe("failed");
    expect(blocked!.error).toBe(
      `The bucket does not list 1 snapshot(s) the app knows of: ${saved!.snapshotId!.slice(0, 8)} (this app). ` +
        "Retention and prune were skipped, so that no data is removed; the next upkeep checks again",
    );
    expect(blocked!.log.join("\n")).not.toMatch(/Applying retention|Removing data/);
    expect(await list(repository, "packs")).toEqual(packs);

    // Listed again: the snapshot is whole, and the upkeep goes on as usual.
    await showSnapshot();
    const dumped = await runRestic(repository, ["dump", "--no-lock", saved!.snapshotId!, "/backups.dump"]);
    expect(dumped.code).toBe(0);
    expect(dumped.stdout.length).toBeGreaterThan(0);
    const next = await runUpkeep(admin);
    expect(next.error).toBeNull();
    expect(next.status).toBe("succeeded");
    expect(next.log.join("\n")).toMatch(/Removing data no snapshot uses/);
  });

  it("removes data again after a week, and puts it back once the snapshot is listed again", async () => {
    const admin = await createUser();
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    expect((await runUpkeep(admin)).status).toBe("succeeded");
    const [first] = await getDb().select().from(runs).where(eq(runs.kind, "self"));
    // As in the incident: the snapshot and the index that names its packs are not listed.
    const show = [await hide(`${prefix}/snapshots/${first!.snapshotId}`)];
    for (const index of await list(repository, "index")) show.push(await hide(`${prefix}/index/${index}`));

    // The listing the upkeep compares with is more than a week old: it removes data again.
    const record = await readSetting<{ at: string }>(getDb(), LISTED_SNAPSHOTS_KEY);
    await writeSetting(getDb(), LISTED_SNAPSHOTS_KEY, {
      ...record,
      at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
    });
    const late = await runUpkeep(admin);
    expect(late.error).toBeNull();
    expect(late.log.join("\n")).toMatch(/Removing data no snapshot uses \(prune\)/);

    // The snapshot and the index show up again: the packs come back from the bucket's earlier versions.
    for (const showAgain of show) await showAgain();
    expect((await checkRepository(repository)).missingPacks.length).toBeGreaterThan(0);
    const repaired = await runUpkeep(admin);
    expect(repaired.error).toBeNull();
    expect(repaired.status).toBe("warning");
    expect(repaired.warnings.join("\n")).toMatch(/Put back \d+ lost data file\(s\)/);
    const verified = await runRestic(repository, ["check", "--read-data", "--no-lock"]);
    expect(verified.code).toBe(0);
  });
});
