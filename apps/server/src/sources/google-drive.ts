import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { DriveConfig, SourceTest } from "@backup/shared/api/sources";
import {
  folderName,
  freeBytes,
  outlineStateDir,
  stagingDir,
  type FetchFailure,
  type OutlineItem,
  type OutlineSource,
} from "./outline";
import { copyListed, listRemote, rclone, rcloneSummary, type Remote } from "./rclone";
import { parseServiceAccountKey, sourceSecret, type SourceRow } from "./service";

/*
 * Google Drive through rclone: a service account with domain-wide
 * delegation acts as a Workspace user (`subject`) with read-only access
 * (scope drive.readonly) and lists a shared drive or folders. The backup
 * (outline.ts) downloads only what is new or changed; rclone follows
 * Google's rate limits and exports Google Docs, Sheets and Slides as docx,
 * xlsx and pptx.
 */

/** Google Docs, Sheets, Slides and Drawings as Office files and SVG. */
const EXPORT_FORMATS = "docx,xlsx,pptx,svg";

/** A part of the source (the shared drive, or a folder) and its folder in the copy ("": the copy itself). */
type DriveRemote = Remote & { target: string };

/** The rclone remote of each part of the source (the shared drive, or each folder) and its folder in the copy. */
export function remotesOf(source: Pick<SourceRow, "config">, key: string): DriveRemote[] {
  const drive = source.config as DriveConfig;
  const base = {
    RCLONE_CONFIG_GDRIVE_TYPE: "drive",
    RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
    RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_CREDENTIALS: JSON.stringify(JSON.parse(key)),
    RCLONE_CONFIG_GDRIVE_IMPERSONATE: drive.subject,
    RCLONE_CONFIG_GDRIVE_EXPORT_FORMATS: EXPORT_FORMATS,
    RCLONE_CONFIG_GDRIVE_SKIP_SHORTCUTS: "true",
  };
  if (drive.scope.type === "shared_drive") {
    return [
      { env: { ...base, RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: drive.scope.driveId }, path: "gdrive:", target: "" },
    ];
  }
  const used = new Set<string>();
  return drive.scope.folders.map((folder) => {
    let name = folderName(folder.label) || folder.id;
    for (let index = 2; used.has(name.toLowerCase()); index += 1)
      name = `${folderName(folder.label)} ${index}`;
    used.add(name.toLowerCase());
    return {
      env: { ...base, RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID: folder.id },
      path: "gdrive:",
      target: name,
    };
  });
}

/** Can the service account reach the drive or folders, and how much is there? */
export async function testDrive(source: SourceRow): Promise<SourceTest> {
  const key = sourceSecret(source, "serviceAccountKey");
  if (!parseServiceAccountKey(key)) {
    return {
      ok: false,
      message: "The stored key is not a service account key",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  let items = 0;
  let bytes = 0;
  for (const remote of remotesOf(source, key)) {
    const access = await rclone(
      ["lsf", "gdrive:", "--max-depth", "1"],
      remote.env,
      AbortSignal.timeout(60_000),
    );
    if (access.code !== 0) {
      return {
        ok: false,
        message: `Google Drive refused: ${rcloneSummary(access.errors, `rclone exited with ${access.code}`)}`,
        items: null,
        bytes: null,
        freeBytes: null,
      };
    }
    const size = await rclone(
      ["size", "gdrive:", "--json", "--fast-list"],
      remote.env,
      AbortSignal.timeout(180_000),
    );
    if (size.code === 0) {
      const counted = JSON.parse(size.stdout || "{}") as { count?: number; bytes?: number };
      items += counted.count ?? 0;
      bytes += Math.max(0, counted.bytes ?? 0);
    } else {
      return {
        ok: true,
        message: "Google Drive answers. Counting the files took too long; the first backup shows the size.",
        items: null,
        bytes: null,
        freeBytes: await freeBytes(stagingDir(source.id)),
      };
    }
  }
  return {
    ok: true,
    message:
      "Google Drive answers. Google Docs, Sheets and Slides count once exported, so the backup can be larger.",
    items,
    bytes,
    freeBytes: await freeBytes(stagingDir(source.id)),
  };
}

/** The items of a listing of one part of the drive, under its folder in the copy. */
export function driveItem(
  target: string,
  entry: { path: string; size: number; modTime: string },
): OutlineItem {
  return {
    path: target ? `${target}/${entry.path}` : entry.path,
    // Google Docs, Sheets and Slides have no size before their export: their time tells their changes.
    version: `${entry.size}|${entry.modTime}`,
    size: entry.size >= 0 ? entry.size : null,
    modTime: new Date(entry.modTime),
  };
}

/** The source for the backup: lists the shared drive or folders, downloads the files it is given. */
export function driveOutline(
  source: SourceRow,
  options: { signal: AbortSignal; log: (line: string) => Promise<void> },
): OutlineSource {
  const remotes = remotesOf(source, sourceSecret(source, "serviceAccountKey"));
  return {
    // Google's limit for exports; files of unknown size are mostly exports.
    unknownSize: 10_000_000,
    async list() {
      const items: OutlineItem[] = [];
      const directories: string[] = [];
      const errors: string[] = [];
      let duplicates = 0;
      for (const remote of remotes) {
        await options.log(remote.target ? `Listing the folder ${remote.target}` : "Listing the shared drive");
        if (remote.target) directories.push(remote.target);
        const listed = await listRemote(remote, {
          what: "Google Drive",
          signal: options.signal,
          onEntry: (entry) => {
            if (entry.isDir) directories.push(remote.target ? `${remote.target}/${entry.path}` : entry.path);
            else items.push(driveItem(remote.target, entry));
          },
        });
        duplicates += listed.duplicates.length;
        for (const name of listed.duplicates) {
          errors.push(`${name}: skipped, another item has the same name`.slice(0, 500));
        }
      }
      return {
        items,
        directories,
        errors,
        warnings:
          duplicates > 0
            ? [
                `${duplicates} item(s) skipped: another item in the same folder has the same name; rename them in Drive`,
              ]
            : [],
      };
    },
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      await mkdir(outlineStateDir(source.id), { recursive: true });
      for (const remote of remotes) {
        const prefix = remote.target ? `${remote.target}/` : "";
        const mine = batch.filter((item) => item.path.startsWith(prefix));
        if (mine.length === 0) continue;
        const { errors } = await copyListed(remote, {
          paths: mine.map((item) => item.path.slice(prefix.length)),
          destination: remote.target ? path.join(root, remote.target) : root,
          listFile: path.join(outlineStateDir(source.id), "download.txt"),
          what: "The Google Drive download",
          signal: options.signal,
        });
        for (const error of errors) {
          failures.push({ path: error.object ? `${prefix}${error.object}` : null, message: error.message });
        }
      }
      return failures;
    },
  };
}
