import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config";
import { redact } from "../restic/restic";
import type { SkipRules } from "./skip";

/*
 * rclone reads Google Drive and S3 buckets. It runs without a config file:
 * each remote exists only in its environment (RCLONE_CONFIG_<NAME>_*),
 * never in its arguments. `listRemote` lists what a remote holds;
 * `copyListed` downloads the files of a list into the local copy (the
 * outline, outline.ts).
 */

/** A remote: rclone's environment that defines it, and the path on it (`gdrive:`, `s3source:bucket/folder/`). */
export type Remote = { env: Record<string, string>; path: string };

type RcloneResult = { code: number | null; stdout: string; errors: RcloneError[]; duplicates: string[] };
/**
 * An error rclone logged. `item`: about one file or folder (`object`);
 * `summary`: rclone's count of the item errors at the end of a try;
 * `general`: anything else (sign-in, listing the root, the copy itself).
 */
export type RcloneError = { message: string; object: string | null; kind: "item" | "summary" | "general" };

const SUMMARY = /^(Attempt \d+\/\d+ failed with \d+ errors|Failed to (sync|copy)(:| with \d+ errors))/;
/** A folder could not be listed: what the copy holds of it may be old, so the copy fails. */
const LISTING = /error reading (source|destination)|couldn't list|directory not found/i;
const DUPLICATE = /^Duplicate (object|directory) found in source/;
/** After item errors, sync leaves deleted files in the copy: a notice about the copy, not an item. */
const NOT_DELETING = /^not deleting (files|directories) as there were IO errors/;

/**
 * A message on one line, short enough to keep its cause: URLs lose their
 * query, which for Google's API alone fills the 500 characters before the
 * reason ("unauthorized_client").
 */
function errorMessage(text: string): string {
  return redact(text)
    .replace(/(https?:\/\/[^\s"?]+)\?[^\s"]*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

/** Reads rclone's JSON log (stderr, --use-json-log): the errors, and the items skipped as duplicates. */
export function parseRcloneLog(text: string): { errors: RcloneError[]; duplicates: string[] } {
  const errors: RcloneError[] = [];
  const duplicates: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { level?: string; msg?: string; object?: string };
      const message = errorMessage(String(entry.msg ?? "error"));
      const object = entry.object || null;
      // Drive allows several files with one name in a folder; rclone copies only one of them.
      if (DUPLICATE.test(message)) duplicates.push(object ?? message);
      else if (entry.level === "error" || entry.level === "critical") {
        errors.push({
          message,
          object,
          kind: LISTING.test(message)
            ? "general"
            : NOT_DELETING.test(message)
              ? "summary"
              : object
                ? "item"
                : SUMMARY.test(message)
                  ? "summary"
                  : "general",
        });
      }
    } catch {
      if (/error|failed/i.test(line)) {
        errors.push({ message: errorMessage(line), object: null, kind: "general" });
      }
    }
  }
  return { errors, duplicates };
}

/**
 * Runs rclone with no config file: its remote comes from `env`
 * (RCLONE_CONFIG_<NAME>_*), never from arguments. With `onLine`, stdout goes
 * line by line to it instead of into the result (long listings).
 */
export function rclone(
  args: string[],
  env: Record<string, string>,
  signal?: AbortSignal,
  onLine?: (line: string) => void,
): Promise<RcloneResult> {
  return new Promise((resolve, reject) => {
    // An abort that came before (during an awaited step) fires no event: check it first.
    signal?.throwIfAborted();
    const child = spawn(
      config().RCLONE_BINARY,
      [...args, "--config", "", "--use-json-log", "--log-level", "NOTICE"],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: path.resolve(config().DATA_DIR),
          TZ: config().TZ,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let partial = "";
    let stderr = "";
    let failure: Error | null = null;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (!onLine) {
        stdout = (stdout + chunk).slice(-1_000_000);
        return;
      }
      partial += chunk;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      try {
        for (const line of lines) if (line.trim()) onLine(line);
      } catch (error) {
        // A line that cannot be read ends the listing: never go on with a part of it.
        failure ??= error as Error;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000_000);
    });
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", abort);
      reject(
        new Error(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "The rclone program is not installed"
            : "rclone could not start",
        ),
      );
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", abort);
      try {
        if (onLine && !failure && partial.trim()) onLine(partial);
      } catch (error) {
        failure ??= error as Error;
      }
      if (failure) reject(failure);
      else resolve({ code, stdout, ...parseRcloneLog(stderr) });
    });
  });
}

/** What went wrong, in one line: the first error that is not about a single file, else the first. */
export function rcloneSummary(errors: RcloneError[], fallback: string) {
  return (errors.find((error) => error.kind === "general") ?? errors[0])?.message ?? fallback;
}

/**
 * The errors about single items of an rclone copy, which the backup goes on
 * without. Any other error fails the copy (`what` failed: …), so a backup
 * never saves an outdated copy as if it were current.
 */
export function itemErrors(result: RcloneResult, what: string): RcloneError[] {
  const general = result.errors.filter((error) => error.kind === "general");
  const items = result.errors.filter((error) => error.kind === "item");
  if (result.code !== 0 && (general.length > 0 || items.length === 0)) {
    throw new Error(`${what} failed: ${rcloneSummary(result.errors, `rclone exited with ${result.code}`)}`);
  }
  return items;
}

/** A file or folder as `rclone lsjson` lists it; `path` as rclone writes it in the local copy. */
/** `id`: the item's ID, from sources that have them (Google Drive). */
export type ListedEntry = { path: string; size: number; modTime: string; isDir: boolean; id?: string };

/*
 * rclone lists a name's control characters as their pictures (a line break
 * as ␊, U+240A; DEL as ␡) and quotes a picture that is part of the name
 * (‛␊). It writes local files with the characters themselves. The outline
 * works with the local names; rclone's download list takes its own.
 */
const QUOTE = "\u201b";
const isPicture = (code: number) => (code > 0x2400 && code <= 0x241f) || code === 0x2421;
const isControl = (code: number) => (code > 0 && code <= 0x1f) || code === 0x7f;

/** The local name of a path as rclone lists it. */
export function localName(listed: string): string {
  let local = "";
  for (let index = 0; index < listed.length; index += 1) {
    const char = listed[index]!;
    const next = listed.charCodeAt(index + 1);
    if (char === QUOTE && isPicture(next)) {
      local += listed[(index += 1)];
      continue;
    }
    const code = char.charCodeAt(0);
    local += isPicture(code) ? String.fromCharCode(code === 0x2421 ? 0x7f : code - 0x2400) : char;
  }
  return local;
}

/** The path as rclone lists it, of a local name (the reverse of `localName`). */
export function remoteName(local: string): string {
  let listed = "";
  for (const char of local) {
    const code = char.charCodeAt(0);
    if (isPicture(code)) listed += `${QUOTE}${char}`;
    else if (isControl(code)) listed += String.fromCharCode(code === 0x7f ? 0x2421 : code + 0x2400);
    else listed += char;
  }
  return listed;
}

/** One line of `rclone lsjson` (one entry per line, in a JSON array); null for the array's brackets. */
export function parseListLine(line: string): ListedEntry | null {
  const text = line.trim().replace(/,$/, "");
  if (text === "[" || text === "]" || text === "") return null;
  const entry = JSON.parse(text) as {
    Path?: unknown;
    Size?: unknown;
    ModTime?: unknown;
    IsDir?: unknown;
    ID?: unknown;
  };
  if (typeof entry.Path !== "string" || typeof entry.ModTime !== "string") {
    throw new Error("rclone listed an entry without a path or time");
  }
  return {
    path: localName(entry.Path),
    size: typeof entry.Size === "number" ? entry.Size : -1,
    modTime: entry.ModTime,
    isDir: entry.IsDir === true,
    ...(typeof entry.ID === "string" && entry.ID !== "" ? { id: entry.ID } : {}),
  };
}

/**
 * Lists everything below the remote's path (`rclone lsjson -R`), entry by
 * entry. Any error fails the listing (`what` refused: …): a folder that could
 * not be listed would look empty, and its files deleted.
 */
export async function listRemote(
  remote: Remote,
  options: { args?: string[]; what: string; signal: AbortSignal; onEntry: (entry: ListedEntry) => void },
) {
  let result: RcloneResult;
  try {
    result = await rclone(
      ["lsjson", "-R", "--fast-list", "--no-mimetype", ...(options.args ?? []), remote.path],
      remote.env,
      options.signal,
      (line) => {
        const entry = parseListLine(line);
        if (entry) options.onEntry(entry);
      },
    );
  } catch (error) {
    if (options.signal.aborted) throw error;
    throw new Error(`${options.what} refused: ${(error as Error).message}`, { cause: error });
  }
  if (result.code !== 0 || result.errors.some((error) => error.kind !== "summary")) {
    throw new Error(
      `${options.what} refused: ${rcloneSummary(result.errors, `rclone exited with ${result.code}`)}`,
    );
  }
  return { duplicates: result.duplicates };
}

/**
 * Counts the files below the remote's path and their size, as the backup
 * takes them: those the settings skip apart. `target`: the folder of the
 * remote's files in the copy. Throws as `listRemote` does.
 */
export async function countRemote(
  remote: Remote,
  options: { args?: string[]; what: string; signal: AbortSignal; skip: SkipRules | null; target?: string },
) {
  const counted = { items: 0, bytes: 0, skipped: { items: 0, bytes: 0 } };
  await listRemote(remote, {
    args: ["--files-only", ...(options.args ?? [])],
    what: options.what,
    signal: options.signal,
    onEntry: (entry) => {
      const file = options.target ? `${options.target}/${entry.path}` : entry.path;
      const into = options.skip?.file(file, entry.size >= 0 ? entry.size : null) ? counted.skipped : counted;
      into.items += 1;
      into.bytes += Math.max(0, entry.size);
    },
  });
  return counted;
}

/**
 * Downloads the listed files (local paths relative to the remote's path) into
 * `destination`, whatever is there already (`--no-check-dest`). rclone
 * writes each file under a temporary name first, so a file is there
 * completely or not at all. Errors about single files come back; any other
 * error fails (`what` failed: …).
 */
export async function copyListed(
  remote: Remote,
  options: {
    paths: string[];
    destination: string;
    listFile: string;
    args?: string[];
    what: string;
    signal: AbortSignal;
  },
): Promise<{ errors: RcloneError[]; duplicates: string[] }> {
  // Separated by NUL, which no path holds: a name may hold a line break.
  await writeFile(options.listFile, options.paths.map((item) => `${remoteName(item)}\0`).join(""));
  const result = await rclone(
    [
      "copy",
      remote.path,
      options.destination,
      "--files-from0",
      options.listFile,
      "--no-check-dest",
      "--stats",
      "0",
      ...(options.args ?? []),
    ],
    remote.env,
    options.signal,
  );
  if (options.signal.aborted) throw new Error("Stopped");
  const errors = itemErrors(result, options.what).map((error) => ({
    ...error,
    object: error.object === null ? null : localName(error.object),
  }));
  return { errors, duplicates: result.duplicates };
}
