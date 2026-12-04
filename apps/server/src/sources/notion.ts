import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as wait } from "node:timers/promises";
import type { SourceTest } from "@backup/shared/api/sources";
import { folderName, type FetchFailure, type OutlineItem, type OutlineSource } from "./outline";
import { sourceSecret, type SourceRow } from "./service";

/*
 * Notion: the pages and databases an internal integration is connected to.
 * Notion's API has no choice of teamspaces: the integration sees the pages
 * it is connected to and their children, so admins connect it to the
 * top-level pages of the teamspaces to back up.
 *
 * Search (POST /v1/search) lists pages and databases (data sources, in the
 * API's words). A page's last_edited_time tells whether it changed since the
 * last snapshot: only changed pages are read (the page with every property,
 * and its blocks, recursively). An unchanged page's files are listed as the
 * last snapshot holds them, without asking Notion. Files that Notion hosts
 * are downloaded when the backup asks for them, each with a fresh address
 * (Notion's addresses expire after an hour).
 *
 * Layout of the copy:
 *   index.json                               every page and database: title, parent, address
 *   pages/<page id>/page.json                the page and its blocks (`children` in each block)
 *   pages/<page id>/files/<block id>-<name>  the file of a file, image, video, audio or PDF block
 *   pages/<page id>/files/cover-<name>, icon-<name>, property-<hash>-<n>-<name>
 *                                            the page's cover, icon and files properties
 *   data-sources/<id>/data-source.json       a database's columns (its rows are pages)
 */

/** The API version this client speaks (header Notion-Version). */
export const NOTION_VERSION = "2026-12-01";
const API = "https://api.notion.com";
/** Notion allows about three requests per second on average. */
const MIN_INTERVAL_MS = 350;
const PAGE_SIZE = 100;
/** Notion rounds edit times down to the minute: a page edited this recently is read again next time. */
const SETTLE_MS = 3 * 60_000;
/** Nested blocks deeper than this are not read (a guard against loops). */
const MAX_DEPTH = 40;
/** How long a page's file addresses are used in `fetch` before the page is asked for again. */
const PAGE_CACHE_MS = 10 * 60_000;
const ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
/** A file's name in a page's `files/` folder starts with its key. */
const FILE_KEY =
  /^([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|cover|icon|property-[0-9a-f]{8}-\d+)-/;

export class NotionError extends Error {
  override name = "NotionError";
  constructor(
    message: string,
    /** The HTTP status; null when Notion could not be reached or answered something unexpected. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** A page, data source, block or user, as Notion sends it. */
export type NotionObject = {
  object: string;
  id: string;
  type?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  archived?: boolean;
  has_children?: boolean;
  parent?: unknown;
  url?: string;
  title?: unknown;
  properties?: Record<string, unknown>;
  children?: NotionObject[];
  [key: string]: unknown;
};

type SearchPage = { results: NotionObject[]; next_cursor: string | null; has_more: boolean };
type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (ms, signal) => wait(ms, undefined, signal ? { signal } : undefined);

function errorOf(status: number, body: unknown): NotionError {
  const code = (body as { code?: unknown } | null)?.code;
  if (status === 401) return new NotionError("Notion refused the token", status);
  if (status === 403) return new NotionError("Notion refused: the integration may not read this", status);
  if (status === 404) return new NotionError("Notion does not share this with the integration", status);
  if (status === 429) return new NotionError("Notion's rate limit was reached", status);
  return new NotionError(
    `Notion answered HTTP ${status}${typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? ` (${code})` : ""}`,
    status,
  );
}

/** A small client: one request at a time, at most about three a second, retries on 429 and 5xx. */
export class NotionClient {
  private last = 0;

  constructor(
    private readonly token: string,
    private readonly options: { signal?: AbortSignal; fetchImpl?: typeof fetch; sleep?: Sleep } = {},
  ) {}

  private sleep(ms: number) {
    return (this.options.sleep ?? defaultSleep)(ms, this.options.signal);
  }

  private async pace() {
    const pause = this.last + MIN_INTERVAL_MS - Date.now();
    if (pause > 0) await this.sleep(pause);
    this.last = Date.now();
  }

  async request<T>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const signal = this.options.signal;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      await this.pace();
      let response: Response;
      try {
        response = await fetchImpl(`${API}${pathname}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            "notion-version": NOTION_VERSION,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
            : AbortSignal.timeout(120_000),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= 4) throw new NotionError("Notion is not reachable");
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 5) {
        await response.body?.cancel();
        const retryAfter = Number(response.headers.get("retry-after"));
        const seconds =
          Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) : 2 ** attempt;
        await this.sleep(seconds * 1000);
        continue;
      }
      const data: unknown = await response.json().catch(() => null);
      if (!response.ok) throw errorOf(response.status, data);
      if (data === null || typeof data !== "object")
        throw new NotionError("Notion sent an unexpected answer");
      return data as T;
    }
  }

  /** One page of search results: pages and data sources the integration sees. */
  async search(cursor?: string, pageSize = PAGE_SIZE): Promise<SearchPage> {
    const page = await this.request<Partial<SearchPage>>("POST", "/v1/search", {
      page_size: pageSize,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    // An answer without the list is an error, never an empty list (which would empty the copy).
    if (!Array.isArray(page.results)) throw new NotionError("Notion sent an unexpected answer to search");
    return { results: page.results, next_cursor: page.next_cursor ?? null, has_more: page.has_more === true };
  }

  /** Every search result, page by page, each once. */
  async searchAll(): Promise<NotionObject[]> {
    const found = new Map<string, NotionObject>();
    let cursor: string | undefined;
    for (let page = 0; page < 100_000; page += 1) {
      const answer = await this.search(cursor);
      for (const result of answer.results) {
        if (typeof result?.id === "string") found.set(result.id, result);
      }
      if (!answer.has_more || !answer.next_cursor) break;
      cursor = answer.next_cursor;
    }
    return [...found.values()];
  }

  page(id: string) {
    return this.request<NotionObject>("GET", `/v1/pages/${encodeURIComponent(id)}`);
  }

  block(id: string) {
    return this.request<NotionObject>("GET", `/v1/blocks/${encodeURIComponent(id)}`);
  }

  dataSource(id: string) {
    return this.request<NotionObject>("GET", `/v1/data_sources/${encodeURIComponent(id)}`);
  }

  me() {
    return this.request<NotionObject>("GET", "/v1/users/me");
  }

  /** A block's (or page's) children, all pages of them. */
  async children(id: string): Promise<NotionObject[]> {
    const blocks: NotionObject[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100_000; page += 1) {
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (cursor) query.set("start_cursor", cursor);
      const answer = await this.request<Partial<SearchPage>>(
        "GET",
        `/v1/blocks/${encodeURIComponent(id)}/children?${query}`,
      );
      if (!Array.isArray(answer.results)) throw new NotionError("Notion sent an unexpected list of blocks");
      blocks.push(...answer.results);
      if (!answer.has_more || !answer.next_cursor) break;
      cursor = answer.next_cursor;
    }
    return blocks;
  }
}

/* ---------- Pages, blocks and files ---------- */

/** A failure that ends the run: a refused token, Notion out of reach, a bug. */
function isFatal(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || !(error instanceof NotionError)) return true;
  return error.status === null || error.status === 401 || error.status === 429;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "could not be read");

const isGone = (item: NotionObject) => item.in_trash === true || item.archived === true;

/** Blocks with children of their own that are not read as part of the page. */
const SEPARATE = new Set(["child_page", "child_database", "unsupported"]);

/**
 * The children of a block, recursively, each in `children`. Child pages and
 * databases are items of their own. Children Notion does not return are
 * marked (`children_unread`) and counted.
 */
async function readTree(
  client: NotionClient,
  id: string,
  problems: { count: number },
  signal: AbortSignal | undefined,
  depth = 0,
): Promise<NotionObject[]> {
  const blocks = await client.children(id);
  for (const block of blocks) {
    if (!block.has_children || SEPARATE.has(block.type ?? "")) continue;
    if (depth >= MAX_DEPTH) {
      block.children_unread = true;
      problems.count += 1;
      continue;
    }
    try {
      block.children = await readTree(client, block.id, problems, signal, depth + 1);
    } catch (error) {
      if (isFatal(error, signal)) throw error;
      block.children_unread = true;
      problems.count += 1;
    }
  }
  return blocks;
}

type PageRead = { page: NotionObject; blocks: NotionObject[]; unread: number };

/** A page with every property and its blocks. */
async function readPage(
  client: NotionClient,
  id: string,
  signal: AbortSignal | undefined,
  page?: NotionObject,
): Promise<PageRead> {
  const full = page ?? (await client.page(id));
  const problems = { count: 0 };
  const blocks = await readTree(client, id, problems, signal);
  return { page: full, blocks, unread: problems.count };
}

const pageJson = (read: PageRead) =>
  Buffer.from(JSON.stringify({ page: read.page, blocks: read.blocks }, null, 2));

/** A file Notion hosts: its key in the page, its name, its (expiring) address. */
export type HostedFile = { key: string; name: string; url: string };

/** The address of a Notion-hosted file object (`{type: "file", file: {url}}`); null for external files. */
function hostedUrl(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const file = value as { type?: unknown; file?: { url?: unknown } };
  return file.type === "file" && typeof file.file?.url === "string" ? file.file.url : null;
}

function nameFromUrl(url: string): string | null {
  try {
    const last = new URL(url).pathname.split("/").pop();
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

const shortHash = (text: string, length = 8) =>
  createHash("sha256").update(text).digest("hex").slice(0, length);

/** The file of a file, image, video, audio or PDF block, when Notion hosts it. */
export function blockFile(block: NotionObject): HostedFile | null {
  const value = block.type ? (block[block.type] as { name?: unknown } | undefined) : undefined;
  const url = hostedUrl(value);
  if (!url) return null;
  const name = typeof value?.name === "string" && value.name ? value.name : nameFromUrl(url);
  return { key: block.id, name: name || block.type || "file", url };
}

/** A page's own files that Notion hosts: cover, icon, and the files of its files properties. */
export function pageFiles(page: NotionObject): HostedFile[] {
  const files: HostedFile[] = [];
  for (const key of ["cover", "icon"]) {
    const url = hostedUrl(page[key]);
    if (url) files.push({ key, name: nameFromUrl(url) || key, url });
  }
  for (const property of Object.values(page.properties ?? {})) {
    const { type, id, files: list } = (property ?? {}) as { type?: unknown; id?: unknown; files?: unknown };
    if (type !== "files" || !Array.isArray(list)) continue;
    list.forEach((file: unknown, index) => {
      const url = hostedUrl(file);
      if (!url) return;
      const name = (file as { name?: unknown }).name;
      files.push({
        key: `property-${shortHash(String(id))}-${index}`,
        name: typeof name === "string" && name ? name : nameFromUrl(url) || "file",
        url,
      });
    });
  }
  return files;
}

/** Every Notion-hosted file of a block tree. */
function treeFiles(blocks: NotionObject[], into: HostedFile[] = []): HostedFile[] {
  for (const block of blocks) {
    const file = blockFile(block);
    if (file) into.push(file);
    if (block.children) treeFiles(block.children, into);
  }
  return into;
}

/** Child pages of a block tree, by ID. */
function childPages(blocks: NotionObject[], into: string[] = []): string[] {
  for (const block of blocks) {
    if (block.type === "child_page") into.push(block.id);
    if (block.children) childPages(block.children, into);
  }
  return into;
}

/** The file's name in the page's `files/` folder: its key, then its own name, safe for any file system. */
export function fileName(file: Pick<HostedFile, "key" | "name">): string {
  let name = folderName(file.name) || "file";
  while (Buffer.byteLength(name) > 150) name = name.slice(0, -1);
  return `${file.key}-${name}`;
}

/** A file's version: its place in Notion's storage, without the signature (a new upload gets a new place). */
export function fileVersion(url: string): string {
  try {
    const address = new URL(url);
    return shortHash(`${address.host}${address.pathname}`, 24);
  } catch {
    return shortHash(url, 24);
  }
}

/** An edit time, marked with the time read when it is too recent to be final (Notion rounds it). */
function editVersion(edited: string, now: number): string {
  return now - Date.parse(edited) >= SETTLE_MS ? edited : `${edited} read ${new Date(now).toISOString()}`;
}

/**
 * A page's version: its edit time and its files with theirs. An unchanged
 * page lists its files from this alone; a file whose download failed is
 * listed again with its version, so that the next run downloads it.
 */
export function pageVersion(edited: string, files: [string, string][], now: number): string {
  return JSON.stringify([editVersion(edited, now), files]);
}

function readPageVersion(version: string | undefined): { edited: string; files: [string, string][] } | null {
  if (!version) return null;
  try {
    const [edited, files] = JSON.parse(version) as [unknown, unknown];
    if (typeof edited !== "string" || !Array.isArray(files)) return null;
    if (
      !files.every(
        (file) => Array.isArray(file) && file.length === 2 && file.every((part) => typeof part === "string"),
      )
    )
      return null;
    return { edited, files: files as [string, string][] };
  } catch {
    return null;
  }
}

function plainText(value: unknown): string {
  return Array.isArray(value)
    ? value.map((part) => String((part as { plain_text?: unknown })?.plain_text ?? "")).join("")
    : "";
}

/** A page's or data source's title. */
function titleOf(item: NotionObject): string {
  if (item.object !== "page") return plainText(item.title);
  for (const property of Object.values(item.properties ?? {})) {
    const value = property as { type?: unknown; title?: unknown } | null;
    if (value?.type === "title") return plainText(value.title);
  }
  return "";
}

type IndexEntry = { type: string; title: string; parent: unknown; url: string | null };

const indexEntry = (item: NotionObject): IndexEntry => ({
  type: item.object,
  title: titleOf(item),
  parent: item.parent ?? null,
  url: typeof item.url === "string" ? item.url : null,
});

/** index.json: every page and data source by ID, sorted, without times (an unchanged index is not saved again). */
function indexFile(entries: Map<string, IndexEntry>): OutlineItem {
  const sorted = Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const content = Buffer.from(JSON.stringify({ notionVersion: NOTION_VERSION, items: sorted }, null, 2));
  return {
    path: "index.json",
    version: createHash("sha256").update(content).digest("hex"),
    size: content.length,
    modTime: null,
    content,
  };
}

const timeOf = (edited: string | undefined) => {
  const time = edited ? Date.parse(edited) : Number.NaN;
  return Number.isFinite(time) ? new Date(time) : null;
};

/** Writes a file under a temporary name first, then renames it: completely or not at all. */
async function writeAtomically(target: string, write: (temporary: string) => Promise<void>) {
  const temporary = `${target}.${randomBytes(4).toString("hex")}.download`;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await write(temporary);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/* ---------- The source ---------- */

function clientOf(
  source: SourceRow,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch; sleep?: Sleep },
) {
  return new NotionClient(sourceSecret(source, "token"), options);
}

export async function testNotion(source: SourceRow, fetchImpl?: typeof fetch): Promise<SourceTest> {
  try {
    const client = clientOf(source, { signal: AbortSignal.timeout(120_000), fetchImpl });
    const me = await client.me();
    const bot = me.bot as { workspace_name?: unknown } | undefined;
    const name = typeof me.name === "string" && me.name ? me.name : "the integration";
    const workspace = typeof bot?.workspace_name === "string" ? bot.workspace_name : null;
    const found = await client.search();
    const seen = found.results.filter((item) => !isGone(item)).length;
    const who = `Notion answers as ${name}${workspace ? ` in ${workspace}` : ""}.`;
    if (seen === 0) {
      return {
        ok: false,
        message: `${who} It sees no pages yet: connect it to the top-level pages of the teamspaces to back up.`,
        items: 0,
        bytes: null,
        freeBytes: null,
      };
    }
    return {
      ok: true,
      message: found.has_more
        ? `${who} It sees more than ${seen} pages and databases.`
        : `${who} It sees ${seen} ${seen === 1 ? "page or database" : "pages and databases"}.`,
      items: found.has_more ? null : seen,
      bytes: null,
      freeBytes: null,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Notion could not be reached",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
}

/**
 * The source for the backup: search lists pages and databases; changed pages
 * are read while listing, their files downloaded when the backup asks for
 * them. Throws when search fails or the token is refused.
 */
export function notionOutline(
  source: SourceRow,
  options: {
    signal: AbortSignal;
    log: (line: string) => Promise<void>;
    fetchImpl?: typeof fetch;
    sleep?: Sleep;
  },
): OutlineSource {
  const { signal } = options;
  const client = clientOf(source, { signal, fetchImpl: options.fetchImpl, sleep: options.sleep });
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    unknownSize: 5_000_000,

    async list(previous) {
      // Before search: the time the data sources are read from.
      const now = Date.now();
      const errors: string[] = [];
      const warnings: string[] = [];

      // What the last snapshot holds: each page's version, and the data sources.
      const before = new Map<string, string>();
      const sourcesBefore = new Set<string>();
      for (const [file, version] of previous) {
        const page = /^pages\/([^/]+)\/page\.json$/.exec(file);
        if (page) before.set(page[1]!, version);
        const dataSource = /^data-sources\/([^/]+)\/data-source\.json$/.exec(file);
        if (dataSource) sourcesBefore.add(dataSource[1]!);
      }

      const pages = new Map<string, NotionObject>();
      const dataSources = new Map<string, NotionObject>();
      for (const result of await client.searchAll()) {
        if (!ID.test(result.id) || isGone(result)) continue;
        if (result.object === "page") pages.set(result.id, result);
        else if (result.object === "data_source") dataSources.set(result.id, result);
      }

      const items: OutlineItem[] = [];
      const index = new Map<string, IndexEntry>();
      /** Folders whose state is unknown (their reading failed): they stay as they are. */
      const unknown = new Set<string>();
      let listed = 0;
      let changed = 0;
      let unreadable = 0;
      let incomplete = 0;
      const failed = (folder: string, error: unknown) => {
        if (isFatal(error, signal)) throw error;
        unknown.add(folder);
        unreadable += 1;
        if (unreadable <= 100) errors.push(`${folder}: ${messageOf(error)}`.slice(0, 500));
      };

      // Pages from search, then pages of the last snapshot that search left out (its index lags)
      // and child pages it does not know yet: those are asked for by ID.
      const queue: { id: string; found: NotionObject | null }[] = [...pages.values()].map((page) => ({
        id: page.id,
        found: page,
      }));
      const queued = new Set(pages.keys());
      const enqueue = (id: string) => {
        if (queued.has(id) || !ID.test(id)) return;
        queued.add(id);
        queue.push({ id, found: null });
      };
      for (const id of before.keys()) enqueue(id);

      for (let next = 0; next < queue.length; next += 1) {
        signal.throwIfAborted();
        const { id, found } = queue[next]!;
        const folder = `pages/${id}`;
        try {
          let page = found;
          if (!page) {
            try {
              page = await client.page(id);
            } catch (error) {
              // Deleted, or no longer shared with the integration: it leaves the copy.
              if (error instanceof NotionError && error.status === 404) continue;
              throw error;
            }
            if (isGone(page)) continue;
          }
          index.set(id, indexEntry(page));
          listed += 1;
          const edited = page.last_edited_time ?? "";
          const last = readPageVersion(before.get(id));
          if (last && edited && last.edited === edited) {
            // Unchanged: its files as the last snapshot lists them, without asking Notion.
            items.push({
              path: `${folder}/page.json`,
              version: before.get(id)!,
              size: null,
              modTime: timeOf(edited),
            });
            for (const [name, version] of last.files) {
              items.push({ path: `${folder}/files/${name}`, version, size: null, modTime: null });
            }
            continue;
          }
          // The time it is read from: an edit after it within the same minute keeps the edit time.
          const reading = Date.now();
          const read = await readPage(client, id, signal, found ? undefined : page);
          changed += 1;
          if (read.unread > 0) {
            incomplete += 1;
            errors.push(`${folder}: some blocks could not be read`);
          }
          for (const child of childPages(read.blocks)) enqueue(child);
          const files = new Map<string, string>();
          for (const file of [...pageFiles(read.page), ...treeFiles(read.blocks)]) {
            files.set(fileName(file), fileVersion(file.url));
          }
          const content = pageJson(read);
          const fileList = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
          items.push({
            path: `${folder}/page.json`,
            version: pageVersion(read.page.last_edited_time ?? edited, fileList, reading),
            size: content.length,
            modTime: timeOf(read.page.last_edited_time ?? edited),
            content,
          });
          for (const [name, version] of fileList) {
            items.push({ path: `${folder}/files/${name}`, version, size: null, modTime: null });
          }
        } catch (error) {
          failed(folder, error);
        }
      }

      // Databases: their columns, as search sends them; their rows are pages.
      for (const id of sourcesBefore) {
        if (dataSources.has(id) || !ID.test(id)) continue;
        signal.throwIfAborted();
        try {
          const dataSource = await client.dataSource(id);
          if (!isGone(dataSource)) dataSources.set(id, dataSource);
        } catch (error) {
          if (error instanceof NotionError && error.status === 404) continue;
          failed(`data-sources/${id}`, error);
        }
      }
      for (const [id, dataSource] of dataSources) {
        index.set(id, indexEntry(dataSource));
        const content = Buffer.from(JSON.stringify(dataSource, null, 2));
        items.push({
          path: `data-sources/${id}/data-source.json`,
          version: editVersion(dataSource.last_edited_time ?? "", now),
          size: content.length,
          modTime: timeOf(dataSource.last_edited_time),
          content,
        });
      }
      items.push(indexFile(index));

      await options.log(
        `${listed} pages (${changed} changed, ${unreadable} unreadable), ${dataSources.size} databases`,
      );
      if (index.size === 0) {
        warnings.push("Notion shares no pages with the integration: connect it to the pages to back up");
      }
      if (unreadable > 0) {
        warnings.push(
          `${unreadable} page(s) or database(s) could not be read; the snapshot keeps their earlier version, if any`,
        );
      }
      if (incomplete > 0) warnings.push(`Some blocks of ${incomplete} page(s) could not be read`);
      return {
        items,
        warnings,
        errors,
        keep: (file) => unknown.has(file.split("/").slice(0, 2).join("/")),
      };
    },

    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      const pageCache = new Map<string, { page: NotionObject; at: number }>();
      const pageOf = async (id: string) => {
        const cached = pageCache.get(id);
        if (cached && Date.now() - cached.at < PAGE_CACHE_MS) return cached.page;
        const page = await client.page(id);
        pageCache.set(id, { page, at: Date.now() });
        return page;
      };
      for (const item of batch) {
        signal.throwIfAborted();
        const target = path.join(root, item.path);
        try {
          const match = /^pages\/([^/]+)\/(?:page\.json|files\/([^/]+))$/.exec(item.path);
          if (!match || !ID.test(match[1]!)) {
            failures.push({ path: item.path, message: "not a file of Notion" });
            continue;
          }
          const pageId = match[1]!;
          const name = match[2];
          if (name === undefined) {
            // A page the last snapshot holds, whose empty copy went missing: read it again.
            const read = await readPage(client, pageId, signal);
            await writeAtomically(target, (temporary) => writeFile(temporary, pageJson(read)));
            continue;
          }
          const key = FILE_KEY.exec(name)?.[1];
          if (!key) {
            failures.push({ path: item.path, message: "not a file of Notion" });
            continue;
          }
          // A fresh address: Notion's expire after an hour.
          let file: HostedFile | null;
          if (key === "cover" || key === "icon" || key.startsWith("property-")) {
            file = pageFiles(await pageOf(pageId)).find((candidate) => candidate.key === key) ?? null;
          } else {
            file = blockFile(await client.block(key));
          }
          if (!file) {
            failures.push({ path: item.path, message: "no longer a file in Notion" });
            continue;
          }
          failures.push(...(await download(file.url, target, item.path)));
        } catch (error) {
          if (isFatal(error, signal)) throw error;
          failures.push({ path: item.path, message: messageOf(error) });
        }
      }
      return failures;
    },
  };

  /** Downloads a file from Notion's storage: a signed address, without the token. */
  async function download(url: string, target: string, item: string): Promise<FetchFailure[]> {
    if (!url.startsWith("https://")) return [{ path: item, message: "not a file Notion hosts" }];
    let response: Response;
    try {
      response = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return [{ path: item, message: "the download broke off" }];
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [{ path: item, message: `HTTP ${response.status}` }];
    }
    try {
      await writeAtomically(target, async (temporary) => {
        if (!response.body) await writeFile(temporary, "");
        else
          await pipeline(
            Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
            createWriteStream(temporary),
          );
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return [{ path: item, message: "the download broke off" }];
    }
    return [];
  }
}
