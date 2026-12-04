import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../config";
import { driveItem, listSharedDrives, remotesOf, resolveRemotes, sharedDriveRemotes } from "./google-drive";

const key = JSON.stringify(
  { type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "x" },
  null,
  2,
);

describe("Google Drive", () => {
  it("builds one rclone remote for a shared drive, read-only, as the Workspace user", () => {
    const [remote] = remotesOf(
      { config: { subject: "backup@example.org", scope: { type: "shared_drive", driveId: "0ABCdefGHIjk" } } },
      key,
    );
    expect(remote!.target).toBe("");
    expect(remote!.env).toMatchObject({
      RCLONE_CONFIG_GDRIVE_TYPE: "drive",
      RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
      RCLONE_CONFIG_GDRIVE_IMPERSONATE: "backup@example.org",
      RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: "0ABCdefGHIjk",
      RCLONE_CONFIG_GDRIVE_EXPORT_FORMATS: "docx,xlsx,pptx,svg",
    });
    // The key on one line.
    expect(remote!.env.RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_CREDENTIALS).not.toContain("\n");
  });

  it("gives each folder its own, unique folder in the copy", () => {
    const remotes = remotesOf(
      {
        config: {
          subject: "backup@example.org",
          scope: {
            type: "folders",
            folders: [
              { id: "1aaaaaaaaaaa", label: "Finance/2026" },
              { id: "1bbbbbbbbbbb", label: "finance 2026" },
              { id: "1ccccccccccc", label: "Board" },
            ],
          },
        },
      },
      key,
    );
    expect(remotes.map((remote) => remote.target)).toEqual(["Finance 2026", "finance 2026 2", "Board"]);
    expect(remotes[2]!.env.RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID).toBe("1ccccccccccc");
  });

  it("gives each shared drive its own folder, in the order of their IDs", () => {
    const remotes = sharedDriveRemotes({ RCLONE_CONFIG_GDRIVE_TYPE: "drive" }, [
      { id: "0Bbbbbbbbbbb", name: "Team" },
      { id: "0Cccccccccccc", name: "Finance/2026" },
      { id: "0Aaaaaaaaaaa", name: "team" },
    ]);
    expect(remotes.map((remote) => [remote.target, remote.env.RCLONE_CONFIG_GDRIVE_TEAM_DRIVE])).toEqual([
      ["team", "0Aaaaaaaaaaa"],
      ["Team 2", "0Bbbbbbbbbbb"],
      ["Finance 2026", "0Cccccccccccc"],
    ]);
    expect(remotes[0]!.env).toMatchObject({ RCLONE_CONFIG_GDRIVE_TYPE: "drive" });
    // When "team" goes, "Team" takes its folder: the drive's ID keeps their files apart.
    const file = { path: "plan.pdf", size: 3, modTime: "2026-11-02T10:00:00Z" };
    expect(driveItem("Team", file, "0Aaaaaaaaaaa").version).not.toBe(
      driveItem("Team", file, "0Bbbbbbbbbbb").version,
    );
    expect(driveItem("Team", file, "0Aaaaaaaaaaa").version).toBe("0Aaaaaaaaaaa|3|2026-11-02T10:00:00Z");
    // Folder names fit in a name of the copy (255 bytes) with room for " 2".
    const long = sharedDriveRemotes({}, [{ id: "0D", name: "€".repeat(120) }])[0]!.target;
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
    expect(long).toBe("€".repeat(66));
  });

  it("lists each file under its folder in the copy, with a version from its size and time", () => {
    const item = driveItem("Board", {
      path: "2026/minutes.docx",
      size: -1,
      modTime: "2026-11-02T10:00:00.123Z",
    });
    expect(item).toEqual({
      path: "Board/2026/minutes.docx",
      version: "-1|2026-11-02T10:00:00.123Z",
      size: null,
      modTime: new Date("2026-11-02T10:00:00.123Z"),
    });
    expect(driveItem("", { path: "a.pdf", size: 3, modTime: "2026-11-02T10:00:00Z" })).toMatchObject({
      path: "a.pdf",
      size: 3,
    });
  });
});

describe("all shared drives", () => {
  const source = { config: { subject: "backup@example.org", scope: { type: "all_shared_drives" as const } } };
  let directory: string;
  const previous = process.env.RCLONE_BINARY;

  beforeAll(async () => {
    // A stand-in for rclone: it notes its arguments and environment and prints drives.json.
    directory = await mkdtemp(path.join(os.tmpdir(), "backups-drives-"));
    const script = path.join(directory, "rclone");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        'dir=$(dirname "$0")',
        'printf "%s\\n" "$@" > "$dir/args.txt"',
        'env > "$dir/env.txt"',
        'if [ -f "$dir/drives.json" ]; then cat "$dir/drives.json"; exit 0; fi',
        `echo '{"level":"critical","msg":"Failed to create file system: unauthorized_client"}' >&2`,
        "exit 1",
        "",
      ].join("\n"),
    );
    await chmod(script, 0o755);
    process.env.RCLONE_BINARY = script;
    resetConfigForTests();
  });
  afterAll(async () => {
    if (previous === undefined) delete process.env.RCLONE_BINARY;
    else process.env.RCLONE_BINARY = previous;
    resetConfigForTests();
    await rm(directory, { recursive: true, force: true });
  });

  it("lists the shared drives the user is a member of, as that user", async () => {
    await writeFile(
      path.join(directory, "drives.json"),
      JSON.stringify([
        { id: "0Bbbbbbbbbbb", kind: "drive#drive", name: "Board" },
        { id: "0Aaaaaaaaaaa", kind: "drive#drive", name: "Finance" },
      ]),
    );
    const remotes = await resolveRemotes(source, key, AbortSignal.timeout(10_000));
    expect(remotes.map((remote) => remote.target)).toEqual(["Finance", "Board"]);
    expect(await readFile(path.join(directory, "args.txt"), "utf8")).toMatch(/^backend\ndrives\ngdrive:\n/);
    const env = await readFile(path.join(directory, "env.txt"), "utf8");
    expect(env).toContain("RCLONE_CONFIG_GDRIVE_IMPERSONATE=backup@example.org");
    expect(env).not.toContain("RCLONE_CONFIG_GDRIVE_TEAM_DRIVE");
  });

  it("fails when the user is a member of no shared drive, and when Google refuses", async () => {
    await writeFile(path.join(directory, "drives.json"), "[]");
    expect(await listSharedDrives(source, key, AbortSignal.timeout(10_000))).toEqual([]);
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "The user is a member of no shared drive",
    );
    // A drive without an ID: the list is refused, never backed up in part.
    await writeFile(
      path.join(directory, "drives.json"),
      JSON.stringify([{ id: "0A", name: "A" }, { name: "B" }]),
    );
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "Google Drive sent an unexpected list of shared drives",
    );
    await rm(path.join(directory, "drives.json"));
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "Google Drive refused: Failed to create file system: unauthorized_client",
    );
  });
});
