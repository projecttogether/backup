import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../core/crypto";
import {
  fileName,
  fileVersion,
  NOTION_VERSION,
  notionOutline,
  testNotion,
  type NotionObject,
} from "./notion";
import type { Listing } from "./outline";
import type { SourceRow } from "./service";

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const C = "cccccccc-0000-4000-8000-00000000000c";
const D = "dddddddd-0000-4000-8000-00000000000d";
const E = "eeeeeeee-0000-4000-8000-00000000000e";
const F = "ffffffff-0000-4000-8000-00000000000f";
const DATABASE = "dadadada-0000-4000-8000-000000000001";
const PARAGRAPH = "10000000-0000-4000-8000-000000000001";
const TOGGLE = "10000000-0000-4000-8000-000000000002";
const IMAGE = "10000000-0000-4000-8000-000000000003";
const LINK = "10000000-0000-4000-8000-000000000004";
const CHILD = B;
const OLD = "2026-11-01T10:00:00.000Z";
const TOKEN = "ntn_secret";

/** A Notion-hosted file's address; SIG becomes a new signature in each answer. */
const hosted = (file: string, name: string) => ({
  type: "file",
  file: { url: `https://files.example.org/space/${file}/${name}?X-Amz-Signature=SIG`, expiry_time: OLD },
});
const title = (text: string) => ({ id: "title", type: "title", title: [{ plain_text: text }] });
const block = (id: string, type: string, value: unknown, hasChildren = false): NotionObject => ({
  object: "block",
  id,
  type,
  has_children: hasChildren,
  last_edited_time: OLD,
  [type]: value,
});

/** A stand-in for Notion's API and its file storage, two results per page of every list. */
function fakeNotion() {
  const pages: Record<string, NotionObject> = {
    [A]: {
      object: "page",
      id: A,
      last_edited_time: OLD,
      parent: { type: "workspace", workspace: true },
      url: "https://notion.example.org/Handbook",
      cover: { type: "external", external: { url: "https://example.org/cover.png" } },
      properties: {
        title: title("Handbook"),
        Attachments: {
          id: "a%3Bb",
          type: "files",
          files: [
            { name: "Contract.pdf", ...hosted("f-contract", "Contract.pdf") },
            { name: "Elsewhere", type: "external", external: { url: "https://example.org/file.pdf" } },
          ],
        },
      },
    },
    [B]: {
      object: "page",
      id: B,
      last_edited_time: OLD,
      parent: { type: "page_id", page_id: A },
      url: "https://notion.example.org/Onboarding",
      properties: { title: title("Onboarding") },
    },
  };
  const children: Record<string, NotionObject[]> = {
    [A]: [
      block(PARAGRAPH, "paragraph", { rich_text: [{ plain_text: "Welcome" }] }),
      block(TOGGLE, "toggle", { rich_text: [] }, true),
      block(LINK, "file", {
        type: "external",
        external: { url: "https://example.org/a.pdf" },
        name: "a.pdf",
      }),
      block(CHILD, "child_page", { title: "Onboarding" }, true),
    ],
    [TOGGLE]: [block(IMAGE, "image", { caption: [], ...hosted("f-photo", "photo%201.png") })],
    [B]: [],
  };
  const dataSources: Record<string, NotionObject> = {
    [D]: {
      object: "data_source",
      id: D,
      last_edited_time: OLD,
      title: [{ plain_text: "Tasks" }],
      parent: { type: "database_id", database_id: DATABASE },
      properties: { Name: { id: "title", type: "title", title: {} } },
    },
  };
  const files: Record<string, string> = {
    "/space/f-photo/photo%201.png": "photo",
    "/space/f-contract/Contract.pdf": "contract",
  };
  const state = {
    pages,
    children,
    dataSources,
    files,
    /** IDs search returns, in order. */
    search: [A, B, D] as string[],
    /** Pages Notion answers 404 for. */
    missing: new Set<string>(),
    /** Statuses to answer before the real answer, by "METHOD /path". */
    statuses: {} as Record<string, number[]>,
    token: TOKEN,
  };
  const calls: string[] = [];
  const downloads: { path: string; signature: string | null; authorization: string | null }[] = [];
  let signature = 0;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(
      JSON.stringify(body).replaceAll("SIG", () => String((signature += 1))),
      {
        status,
        headers: { "content-type": "application/json", ...headers },
      },
    );
  const listOf = (items: NotionObject[], cursor: string | null | undefined) => {
    const start = Number(cursor ?? 0);
    const next = start + 2 < items.length ? String(start + 2) : null;
    return json({
      object: "list",
      results: items.slice(start, start + 2),
      next_cursor: next,
      has_more: next !== null,
    });
  };
  const blocks = () => Object.values(children).flat();

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    if (url.host === "files.example.org") {
      downloads.push({
        path: url.pathname,
        signature: url.searchParams.get("X-Amz-Signature"),
        authorization: headers.get("authorization"),
      });
      const body = files[url.pathname];
      return body === undefined ? new Response("", { status: 404 }) : new Response(body);
    }
    expect(url.host).toBe("api.notion.com");
    expect(headers.get("notion-version")).toBe(NOTION_VERSION);
    const key = `${method} ${url.pathname}`;
    calls.push(`${key}${url.search}`);
    if (headers.get("authorization") !== `Bearer ${state.token}`) {
      return json({ object: "error", status: 401, code: "unauthorized" }, 401);
    }
    const status = state.statuses[key]?.shift();
    if (status)
      return json({ object: "error", status, code: "rate_limited" }, status, { "retry-after": "2" });
    const notFound = () => json({ object: "error", status: 404, code: "object_not_found" }, 404);

    if (key === "POST /v1/search") {
      const body = JSON.parse(String(init?.body)) as { start_cursor?: string; page_size?: number };
      expect(body.page_size).toBe(100);
      const results = state.search.map((id) => {
        if (dataSources[id]) return dataSources[id];
        // Search sends a page's title only (2026-12-01).
        const page = pages[id]!;
        return { ...page, properties: { title: page.properties!.title } };
      });
      return listOf(results, body.start_cursor);
    }
    if (key === "GET /v1/users/me") {
      return json({ object: "user", id: E, type: "bot", name: "Backup", bot: { workspace_name: "Example" } });
    }
    let match = /^\/v1\/pages\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const page = pages[match[1]!];
      return page && !state.missing.has(match[1]!) ? json(page) : notFound();
    }
    match = /^\/v1\/blocks\/([^/]+)\/children$/.exec(url.pathname);
    if (match) {
      expect(url.searchParams.get("page_size")).toBe("100");
      const list = children[match[1]!];
      return list && !state.missing.has(match[1]!)
        ? listOf(list, url.searchParams.get("start_cursor"))
        : notFound();
    }
    match = /^\/v1\/blocks\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const found = blocks().find((item) => item.id === match![1]);
      return found ? json(found) : notFound();
    }
    match = /^\/v1\/data_sources\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const found = dataSources[match[1]!];
      return found ? json(found) : notFound();
    }
    return notFound();
  }) as typeof fetch;

  return { state, calls, downloads, fetchImpl };
}

let root: string;
const source = (token = TOKEN) =>
  ({
    id: "11111111-1111-4111-8111-111111111111",
    kind: "notion",
    config: {},
    secrets: { token: encryptSecret(token) },
  }) as unknown as SourceRow;

function outlineOf(
  fake: ReturnType<typeof fakeNotion>,
  options: { sleeps?: number[]; signal?: AbortSignal } = {},
) {
  const lines: string[] = [];
  const outline = notionOutline(source(), {
    signal: options.signal ?? new AbortController().signal,
    log: async (line) => void lines.push(line),
    fetchImpl: fake.fetchImpl,
    sleep: async (ms) => void options.sleeps?.push(ms),
  });
  return { outline, lines };
}

const pathsOf = (listing: Listing) => listing.items.map((item) => item.path).sort();
const itemOf = (listing: Listing, file: string) => listing.items.find((item) => item.path === file)!;
const contentOf = (listing: Listing, file: string) =>
  JSON.parse(String(itemOf(listing, file).content)) as Record<string, unknown>;
/** What a snapshot of the listing holds: each path with its version. */
const versionsOf = (listing: Listing) => new Map(listing.items.map((item) => [item.path, item.version]));

const PHOTO = `pages/${A}/files/${IMAGE}-photo 1.png`;

describe("the Notion source", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "backups-notion-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists every search page, reads changed pages with their blocks, and lists their files", async () => {
    const fake = fakeNotion();
    const { outline, lines } = outlineOf(fake);
    const listing = await outline.list(new Map());
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    const contract = pathsOf(listing).find((file) => file.includes("/files/property-"))!;
    expect(contract).toMatch(new RegExp(`^pages/${A}/files/property-[0-9a-f]{8}-0-Contract\\.pdf$`));
    expect(pathsOf(listing)).toEqual(
      [
        "index.json",
        `data-sources/${D}/data-source.json`,
        `pages/${A}/page.json`,
        PHOTO,
        contract,
        `pages/${B}/page.json`,
      ].sort(),
    );
    // Search page by page.
    expect(fake.calls.filter((call) => call.startsWith("POST /v1/search"))).toHaveLength(2);
    expect(lines).toEqual(["2 pages (2 changed, 0 unreadable), 1 databases"]);

    // The page with every property, and its blocks with their children; the child page is an item of its own.
    const page = contentOf(listing, `pages/${A}/page.json`) as { page: NotionObject; blocks: NotionObject[] };
    expect(Object.keys(page.page.properties!)).toEqual(["title", "Attachments"]);
    expect(page.blocks.map((item) => item.id)).toEqual([PARAGRAPH, TOGGLE, LINK, CHILD]);
    expect(page.blocks[1]!.children!.map((item) => item.id)).toEqual([IMAGE]);
    expect(page.blocks[3]!.children).toBeUndefined();
    expect(fake.calls).toContain(`GET /v1/blocks/${A}/children?page_size=100&start_cursor=2`);
    expect(fake.calls.filter((call) => call.startsWith(`GET /v1/blocks/${CHILD}/children`))).toHaveLength(1);
    expect(itemOf(listing, `pages/${A}/page.json`).modTime).toEqual(new Date(OLD));

    // Files: only those Notion hosts, versioned by their place in Notion's storage.
    const photo = itemOf(listing, PHOTO);
    expect(photo).toMatchObject({ size: null });
    expect(photo.content).toBeUndefined();
    expect(photo.version).toBe(fileVersion("https://files.example.org/space/f-photo/photo%201.png"));

    // The index: every page and database, sorted, without times.
    expect(contentOf(listing, "index.json")).toEqual({
      notionVersion: NOTION_VERSION,
      items: {
        [A]: {
          type: "page",
          title: "Handbook",
          parent: { type: "workspace", workspace: true },
          url: "https://notion.example.org/Handbook",
        },
        [B]: {
          type: "page",
          title: "Onboarding",
          parent: { type: "page_id", page_id: A },
          url: "https://notion.example.org/Onboarding",
        },
        [D]: {
          type: "data_source",
          title: "Tasks",
          parent: { type: "database_id", database_id: DATABASE },
          url: null,
        },
      },
    });
    expect(Object.keys(contentOf(listing, "index.json").items as object)).toEqual([A, B, D]);
    expect(contentOf(listing, `data-sources/${D}/data-source.json`)).toMatchObject({
      id: D,
      object: "data_source",
    });
    expect(itemOf(listing, `data-sources/${D}/data-source.json`).version).toBe(OLD);
  });

  it("lists an unchanged page as the last snapshot holds it, without asking Notion", async () => {
    const fake = fakeNotion();
    const first = await outlineOf(fake).outline.list(new Map());
    const previous = versionsOf(first);
    // The photo's download failed last time: the snapshot does not hold it.
    previous.delete(PHOTO);

    fake.calls.length = 0;
    const second = await outlineOf(fake).outline.list(previous);
    expect(fake.calls.every((call) => call.startsWith("POST /v1/search"))).toBe(true);
    expect(pathsOf(second)).toEqual(pathsOf(first));
    for (const item of second.items) {
      expect(item.version).toBe(itemOf(first, item.path).version);
      if (item.path.startsWith("pages/")) expect(item.content).toBeUndefined();
    }
    // The index is the same, so it is not saved again.
    expect(itemOf(second, "index.json").version).toBe(itemOf(first, "index.json").version);

    // A page edited since is read again; the others are not.
    fake.state.pages[B]!.last_edited_time = "2026-11-02T08:00:00.000Z";
    fake.calls.length = 0;
    const third = await outlineOf(fake).outline.list(versionsOf(first));
    expect(fake.calls.filter((call) => !call.startsWith("POST /v1/search"))).toEqual([
      `GET /v1/pages/${B}`,
      `GET /v1/blocks/${B}/children?page_size=100`,
    ]);
    expect(itemOf(third, `pages/${B}/page.json`).content).toBeDefined();
    expect(itemOf(third, `pages/${A}/page.json`).content).toBeUndefined();
  });

  it("reads a page edited in the last minutes again next time (Notion rounds edit times)", async () => {
    const fake = fakeNotion();
    const recent = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    fake.state.pages[B]!.last_edited_time = recent;
    const first = await outlineOf(fake).outline.list(new Map());
    expect(itemOf(first, `pages/${B}/page.json`).version).toContain(" read ");
    fake.calls.length = 0;
    await outlineOf(fake).outline.list(versionsOf(first));
    expect(fake.calls).toContain(`GET /v1/blocks/${B}/children?page_size=100`);
    expect(fake.calls).not.toContain(`GET /v1/blocks/${A}/children?page_size=100`);
  });

  it("downloads files with a fresh address, without the token, and writes only what it is given", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const listing = await outline.list(new Map());
    const contract = listing.items.find((item) => item.path.includes("/files/property-"))!;
    const page = contentOf(listing, `pages/${A}/page.json`) as { blocks: NotionObject[] };
    const image = page.blocks[1]!.children![0]!.image as { file: { url: string } };
    const listedSignature = new URL(image.file.url).searchParams.get("X-Amz-Signature");
    expect(fake.downloads).toEqual([]);
    fake.calls.length = 0;

    expect(await outline.fetch([itemOf(listing, PHOTO), contract], root)).toEqual([]);
    expect(fake.calls).toEqual([`GET /v1/blocks/${IMAGE}`, `GET /v1/pages/${A}`]);
    expect(fake.downloads.map((download) => download.path)).toEqual([
      "/space/f-photo/photo%201.png",
      "/space/f-contract/Contract.pdf",
    ]);
    // The addresses of this fetch, not those of the listing; never the token.
    expect(fake.downloads[0]!.signature).not.toBe(listedSignature);
    for (const download of fake.downloads) expect(download.authorization).toBeNull();
    expect(await readFile(path.join(root, PHOTO), "utf8")).toBe("photo");
    expect(await readFile(path.join(root, contract.path), "utf8")).toBe("contract");
    expect((await readdir(path.join(root, "pages", A, "files"))).sort()).toEqual(
      [path.basename(PHOTO), path.basename(contract.path)].sort(),
    );

    // A file gone from Notion, or one its storage does not hand out, is reported; nothing else is written.
    delete fake.state.files["/space/f-photo/photo%201.png"];
    await rm(path.join(root, "pages"), { recursive: true });
    const gone = { ...contract, path: `pages/${A}/files/${LINK}-a.pdf` };
    expect(await outline.fetch([itemOf(listing, PHOTO), gone], root)).toEqual([
      { path: PHOTO, message: "HTTP 404" },
      { path: gone.path, message: "no longer a file in Notion" },
    ]);
    expect(await readdir(root)).toEqual([]);
  });

  it("reads a page again when its empty copy is missing", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const first = await outline.list(new Map());
    const second = await outlineOf(fake).outline.list(versionsOf(first));
    const page = itemOf(second, `pages/${B}/page.json`);
    expect(page.content).toBeUndefined();
    expect(await outline.fetch([page], root)).toEqual([]);
    const written = JSON.parse(await readFile(path.join(root, page.path), "utf8")) as { page: NotionObject };
    expect(written.page.id).toBe(B);
  });

  it("waits as Retry-After says when Notion answers 429", async () => {
    const fake = fakeNotion();
    fake.state.statuses["POST /v1/search"] = [429];
    fake.state.statuses[`GET /v1/blocks/${A}/children`] = [503];
    const sleeps: number[] = [];
    const listing = await outlineOf(fake, { sleeps }).outline.list(new Map());
    expect(listing.errors).toEqual([]);
    expect(sleeps.filter((ms) => ms === 2000)).toHaveLength(2);
    // The first page of search twice (429), then the second page.
    expect(fake.calls.filter((call) => call === "POST /v1/search")).toHaveLength(3);
  });

  it("keeps the folder of a page it cannot read, and goes on with the others", async () => {
    const fake = fakeNotion();
    fake.state.search.push(C);
    fake.state.pages[C] = { ...fake.state.pages[B]!, id: C };
    fake.state.missing.add(C);
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([`pages/${C}: Notion does not share this with the integration`]);
    expect(listing.warnings).toEqual([
      "1 page(s) or database(s) could not be read; the snapshot keeps their earlier version, if any",
    ]);
    expect(listing.keep!(`pages/${C}/page.json`)).toBe(true);
    expect(listing.keep!(`pages/${C}/files/${IMAGE}-x.png`)).toBe(true);
    expect(listing.keep!(`pages/${A}/page.json`)).toBe(false);
    expect(pathsOf(listing)).toContain(`pages/${A}/page.json`);
    expect(pathsOf(listing)).not.toContain(`pages/${C}/page.json`);
  });

  it("marks blocks whose children Notion does not return, and saves the rest of the page", async () => {
    const fake = fakeNotion();
    fake.state.missing.add(TOGGLE);
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([`pages/${A}: some blocks could not be read`]);
    expect(listing.warnings).toEqual(["Some blocks of 1 page(s) could not be read"]);
    const page = contentOf(listing, `pages/${A}/page.json`) as { blocks: NotionObject[] };
    expect(page.blocks[1]).toMatchObject({ id: TOGGLE, children_unread: true });
    expect(pathsOf(listing)).not.toContain(PHOTO);
  });

  it("asks for pages of the last snapshot that search left out; deleted ones leave", async () => {
    const fake = fakeNotion();
    const first = await outlineOf(fake).outline.list(new Map());
    const previous = versionsOf(first);
    previous.set(`pages/${F}/page.json`, JSON.stringify([OLD, []]));
    // Search's index lags: it leaves out B, which still exists.
    fake.state.search = [A, D];
    fake.calls.length = 0;
    const listing = await outlineOf(fake).outline.list(previous);
    expect(fake.calls.filter((call) => call.startsWith("GET"))).toEqual([
      `GET /v1/pages/${B}`,
      `GET /v1/pages/${F}`,
    ]);
    expect(pathsOf(listing)).toContain(`pages/${B}/page.json`);
    expect(pathsOf(listing).some((file) => file.startsWith(`pages/${F}/`))).toBe(false);
    expect(listing.keep!(`pages/${F}/page.json`)).toBe(false);
    expect(listing.errors).toEqual([]);
  });

  it("finds child pages search does not know yet", async () => {
    const fake = fakeNotion();
    fake.state.search = [A];
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(pathsOf(listing)).toContain(`pages/${B}/page.json`);
  });

  it("fails when Notion refuses the token, and stops when the run is cancelled", async () => {
    const fake = fakeNotion();
    fake.state.token = "ntn_other";
    await expect(outlineOf(fake).outline.list(new Map())).rejects.toThrow("Notion refused the token");

    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      outlineOf(fakeNotion(), { signal: cancelled.signal }).outline.list(new Map()),
    ).rejects.toThrow();
  });

  it("warns when the integration sees nothing", async () => {
    const fake = fakeNotion();
    fake.state.search = [];
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(pathsOf(listing)).toEqual(["index.json"]);
    expect(listing.warnings).toEqual([
      "Notion shares no pages with the integration: connect it to the pages to back up",
    ]);
  });

  it("tests the connection: the integration's name and what it sees", async () => {
    const fake = fakeNotion();
    // One page of search: two results and more to come.
    expect(await testNotion(source(), fake.fetchImpl)).toEqual({
      ok: true,
      message: "Notion answers as Backup in Example. It sees more than 2 pages and databases.",
      items: null,
      bytes: null,
      freeBytes: null,
    });
    fake.state.search = [A];
    expect(await testNotion(source(), fake.fetchImpl)).toMatchObject({
      ok: true,
      message: "Notion answers as Backup in Example. It sees 1 page or database.",
      items: 1,
    });
    fake.state.search = [];
    expect(await testNotion(source(), fake.fetchImpl)).toMatchObject({
      ok: false,
      message:
        "Notion answers as Backup in Example. It sees no pages yet: connect it to the top-level pages of the teamspaces to back up.",
    });
    expect(await testNotion(source("ntn_wrong"), fake.fetchImpl)).toMatchObject({
      ok: false,
      message: "Notion refused the token",
    });
  });

  it("names files safely, by their key and name", () => {
    expect(fileName({ key: IMAGE, name: "a/b:c.png" })).toBe(`${IMAGE}-a b c.png`);
    expect(fileName({ key: "cover", name: "" })).toBe("cover-file");
    expect(Buffer.byteLength(fileName({ key: "icon", name: "ü".repeat(100) }))).toBeLessThanOrEqual(155);
    expect(fileVersion("https://files.example.org/a/b.png?X-Amz-Signature=1")).toBe(
      fileVersion("https://files.example.org/a/b.png?X-Amz-Signature=2"),
    );
  });
});
