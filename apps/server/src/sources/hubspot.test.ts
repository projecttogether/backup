import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../core/crypto";
import { ASSOCIATION_PAIRS, hubspotOutline, missingScopes, spoolDir, testHubSpot } from "./hubspot";
import type { OutlineItem } from "./outline";
import type { SourceRow } from "./service";

type Account = {
  /** Record IDs by object, in the order the list answers them. */
  records: Record<string, number[]>;
  /** Associated IDs, by "<from>-<to>" and the from ID. */
  associations?: Record<string, Record<number, number[]>>;
  /** Objects whose every request HubSpot refuses (a missing scope). */
  refused?: string[];
  /** Answers 429 to the first request of a path, once. */
  tooMany?: { path: string; policy: string };
  /** IDs listed but gone by the time they are read. */
  deleted?: number[];
  token?: string;
};

const PROPERTIES = ["email", "firstname", "hs_object_id", "lastname"];

/** A stand-in for HubSpot's API: lists in pages of 2, batch reads, v4 associations in pages of 2. */
function fakeHubSpot(account: Account) {
  const calls: string[] = [];
  const batchReads: { object: string; properties: string[]; ids: string[] }[] = [];
  let tooMany = account.tooMany ? 1 : 0;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const page = <T>(list: T[], after: string | null, size = 2) => {
    const start = Number(after ?? 0);
    const next = start + size < list.length ? { next: { after: String(start + size) } } : undefined;
    return { results: list.slice(start, start + size), ...(next ? { paging: next } : {}) };
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${account.token ?? "pat-eu1-token"}`) {
      return json({ status: "error", category: "INVALID_AUTHENTICATION" }, 401);
    }
    if (tooMany > 0 && url.pathname === account.tooMany!.path) {
      tooMany -= 1;
      return json({ status: "error", policyName: account.tooMany!.policy }, 429, { "retry-after": "2" });
    }
    const object = /^\/crm\/v[34]\/(?:objects|properties|pipelines|associations)\/([a-z]+)/.exec(
      url.pathname,
    )?.[1];
    const to = /^\/crm\/v4\/(?:associations\/[a-z]+|objects\/[a-z]+\/\d+\/associations)\/([a-z]+)/.exec(
      url.pathname,
    )?.[1];
    if ((object && account.refused?.includes(object)) || (to && account.refused?.includes(to))) {
      return json(
        {
          status: "error",
          message: "This app hasn't been granted all required scopes to make this call.",
          errors: [
            {
              message: "One or more of the following scopes are required.",
              context: {
                requiredGranularScopes: [object === "tickets" ? "tickets" : `crm.objects.${object}.read`],
              },
            },
          ],
          category: "MISSING_SCOPES",
        },
        403,
      );
    }
    if (url.pathname === "/account-info/v3/details")
      return json({ portalId: 4711, timeZone: "Europe/Berlin" });
    if (url.pathname === "/crm/v3/owners") {
      const owners =
        url.searchParams.get("archived") === "true"
          ? [{ id: "9", email: "gone@example.org", archived: true }]
          : [
              { id: "12", email: "grace@example.org", archived: false },
              { id: "3", email: "ada@example.org", archived: false },
            ];
      return json(page(owners, url.searchParams.get("after"), 1));
    }
    const pipeline = /^\/crm\/v3\/pipelines\/(deals|tickets)$/.exec(url.pathname);
    if (pipeline) return json({ results: [{ id: "default", label: "Pipeline", stages: [] }] });
    if (/^\/crm\/v3\/properties\/[a-z]+$/.test(url.pathname)) {
      return json({
        results: [...PROPERTIES].reverse().map((name) => ({ name, label: name, type: "string" })),
      });
    }
    const list = /^\/crm\/v3\/objects\/([a-z]+)$/.exec(url.pathname);
    if (list) {
      expect(url.searchParams.get("archived")).toBe("false");
      const ids = (account.records[list[1]!] ?? []).map((id) => ({ id: String(id), properties: {} }));
      return json(page(ids, url.searchParams.get("after")));
    }
    const read = /^\/crm\/v3\/objects\/([a-z]+)\/batch\/read$/.exec(url.pathname);
    if (read) {
      const body = JSON.parse(String(init?.body)) as { properties: string[]; inputs: { id: string }[] };
      batchReads.push({
        object: read[1]!,
        properties: body.properties,
        ids: body.inputs.map((item) => item.id),
      });
      const found = body.inputs.filter((item) => !account.deleted?.includes(Number(item.id)));
      const missing = body.inputs.filter((item) => account.deleted?.includes(Number(item.id)));
      return json(
        {
          status: "COMPLETE",
          // In no particular order, as HubSpot does not promise one.
          results: found.reverse().map((item) => ({
            id: item.id,
            properties: {
              hs_object_id: item.id,
              firstname: `First ${item.id}`,
              lastname: null,
              email: `person${item.id}@example.org`,
            },
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-02-01T00:00:00Z",
            archived: false,
          })),
          ...(missing.length > 0
            ? {
                numErrors: 1,
                errors: [
                  {
                    status: "error",
                    category: "OBJECT_NOT_FOUND",
                    message: "Could not get some CONTACT objects, they may be deleted or not exist.",
                    context: { ids: missing.map((item) => item.id) },
                  },
                ],
              }
            : {}),
        },
        missing.length > 0 ? 207 : 200,
      );
    }
    const associations = /^\/crm\/v4\/associations\/([a-z]+)\/([a-z]+)\/batch\/read$/.exec(url.pathname);
    if (associations) {
      const pair = account.associations?.[`${associations[1]}-${associations[2]}`] ?? {};
      const body = JSON.parse(String(init?.body)) as { inputs: { id: string }[] };
      return json({
        status: "COMPLETE",
        results: body.inputs
          .filter((item) => pair[Number(item.id)])
          .map((item) => ({
            from: { id: item.id },
            ...page(
              pair[Number(item.id)]!.map((id) => ({
                toObjectId: id,
                associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }],
              })),
              null,
            ),
          }))
          .map(({ results, ...rest }) => ({ ...rest, to: results })),
      });
    }
    const more = /^\/crm\/v4\/objects\/([a-z]+)\/(\d+)\/associations\/([a-z]+)$/.exec(url.pathname);
    if (more) {
      const targets = account.associations?.[`${more[1]}-${more[3]}`]?.[Number(more[2])] ?? [];
      return json(
        page(
          targets.map((id) => ({
            toObjectId: id,
            associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }],
          })),
          url.searchParams.get("after"),
        ),
      );
    }
    return json({ status: "error", message: "Not found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls, batchReads };
}

let source: SourceRow;
let root: string;
const waits: number[] = [];

const outlineOf = (fetchImpl: typeof fetch, chunkRecords?: number) =>
  hubspotOutline(source, {
    signal: new AbortController().signal,
    log: async () => undefined,
    fetchImpl,
    baseUrl: "https://api.hubapi.test",
    minIntervalMs: 0,
    delay: async (ms) => {
      waits.push(ms);
    },
    chunkRecords,
  });

const lines = async (file: string) =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { id: string; properties: Record<string, unknown> });

const files = (items: OutlineItem[]) =>
  Object.fromEntries(
    items.filter((item) => item.content === undefined).map((item) => [item.path, item.version]),
  );

describe("the HubSpot export", () => {
  beforeEach(async () => {
    source = {
      id: randomUUID(),
      config: {},
      secrets: { accessToken: encryptSecret("pat-eu1-token") },
    } as unknown as SourceRow;
    root = await mkdtemp(path.join(os.tmpdir(), "backups-hubspot-"));
    waits.length = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(spoolDir(source.id), { recursive: true, force: true });
  });

  it("lists every record with all properties, sorted by ID, and the small lists in memory", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [5, 1, 3, 2, 4], companies: [7], deals: [] },
      associations: { "contacts-companies": { 1: [7], 3: [7] } },
    });
    const listing = await outlineOf(fake.fetchImpl).list();
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    const paths = listing.items.map((item) => item.path).sort();
    expect(paths).toEqual(
      expect.arrayContaining([
        "export.json",
        "owners.json",
        "pipelines/deals.json",
        "pipelines/tickets.json",
        "properties/contacts.json",
        "properties/calls.json",
        "contacts/records-1.ndjson",
        "companies/records-7.ndjson",
        "associations/contacts-companies/from-1.ndjson",
      ]),
    );
    // Objects without records have no files.
    expect(paths.some((file) => file.startsWith("deals/") || file.startsWith("calls/"))).toBe(false);

    // Listed in pages of 2, read in one batch with every property.
    const contactsReads = fake.batchReads.filter((read) => read.object === "contacts");
    expect(contactsReads).toEqual([
      { object: "contacts", properties: PROPERTIES, ids: ["1", "2", "3", "4", "5"] },
    ]);
    expect(fake.calls.filter((call) => call === "GET /crm/v3/objects/contacts")).toHaveLength(3);
    // Nothing is read for pairs with an empty side.
    expect(fake.calls.some((call) => call.startsWith("POST /crm/v4/associations/contacts/deals"))).toBe(
      false,
    );

    const spool = spoolDir(source.id);
    const records = await lines(path.join(spool, "contacts/records-1.ndjson"));
    expect(records.map((record) => record.id)).toEqual(["1", "2", "3", "4", "5"]);
    // Properties sorted by name; empty ones are left out.
    expect(records[0]).toEqual({
      id: "1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
      properties: { email: "person1@example.org", firstname: "First 1", hs_object_id: "1" },
    });
    const item = listing.items.find((entry) => entry.path === "contacts/records-1.ndjson")!;
    expect(item.content).toBeUndefined();
    expect(item.size).toBe((await stat(path.join(spool, item.path))).size);
    expect(item.version).toMatch(/^[0-9a-f]{64}$/);

    expect(await readFile(path.join(spool, "associations/contacts-companies/from-1.ndjson"), "utf8")).toBe(
      [1, 3]
        .map((id) =>
          JSON.stringify({
            from: String(id),
            to: [{ id: "7", types: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }] }],
          }),
        )
        .join("\n") + "\n",
    );
    const owners = JSON.parse(
      String(listing.items.find((entry) => entry.path === "owners.json")!.content),
    ) as {
      id: string;
    }[];
    expect(owners.map((owner) => owner.id)).toEqual(["3", "9", "12"]);
    const summary = JSON.parse(
      String(listing.items.find((entry) => entry.path === "export.json")!.content),
    ) as {
      portalId: number;
      objects: Record<string, number | null>;
      associations: Record<string, number | null>;
    };
    expect(summary.portalId).toBe(4711);
    expect(summary.objects).toMatchObject({ contacts: 5, companies: 1, deals: 0, tickets: 0, emails: 0 });
    expect(summary.associations["contacts-companies"]).toBe(2);
    expect(Object.keys(summary.associations)).toHaveLength(ASSOCIATION_PAIRS.length);
  });

  it("splits records into files at stable boundaries: an unchanged account keeps its versions", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => 1000 + index * 7);
    const first = await outlineOf(fakeHubSpot({ records: { contacts: ids } }).fetchImpl, 5).list();
    const before = files(first.items);
    const chunks = Object.keys(before).filter((file) => file.startsWith("contacts/"));
    expect(chunks.length).toBeGreaterThan(6);
    let total = 0;
    for (const chunk of chunks) {
      const records = await lines(path.join(spoolDir(source.id), chunk));
      expect(records.length).toBeLessThanOrEqual(5);
      expect(chunk).toBe(`contacts/records-${records[0]!.id}.ndjson`);
      total += records.length;
    }
    expect(total).toBe(60);

    // The same account again (listed in another order): the same files and versions.
    const again = await outlineOf(
      fakeHubSpot({ records: { contacts: [...ids].reverse() } }).fetchImpl,
      5,
    ).list();
    expect(files(again.items)).toEqual(before);

    // One record gone in the middle: only the files around it change.
    const fewer = await outlineOf(
      fakeHubSpot({ records: { contacts: ids.filter((id) => id !== ids[30]) } }).fetchImpl,
      5,
    ).list();
    const after = files(fewer.items);
    const changed = new Set(
      [...Object.keys(before), ...Object.keys(after)].filter((file) => before[file] !== after[file]),
    );
    expect(changed.size).toBeGreaterThan(0);
    expect(changed.size).toBeLessThanOrEqual(3);
  });

  it("waits as HubSpot asks after a 429, and leaves out records deleted since the list", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3] },
      deleted: [2],
      tooMany: { path: "/crm/v3/objects/contacts/batch/read", policy: "TEN_SECONDLY_ROLLING" },
    });
    const listing = await outlineOf(fake.fetchImpl).list();
    expect(listing.errors).toEqual([]);
    expect(waits.some((ms) => ms > 1500 && ms <= 2000)).toBe(true);
    expect(fake.calls.filter((call) => call === "POST /crm/v3/objects/contacts/batch/read")).toHaveLength(2);
    const records = await lines(path.join(spoolDir(source.id), "contacts/records-1.ndjson"));
    expect(records.map((record) => record.id)).toEqual(["1", "3"]);
  });

  it("fails the run when the daily limit is used up or the token is refused", async () => {
    const daily = fakeHubSpot({
      records: { contacts: [1] },
      tooMany: { path: "/crm/v3/objects/contacts", policy: "DAILY" },
    });
    await expect(outlineOf(daily.fetchImpl).list()).rejects.toThrow(/daily API limit/);
    const refused = fakeHubSpot({ records: { contacts: [1] }, token: "pat-eu1-other" });
    await expect(outlineOf(refused.fetchImpl).list()).rejects.toThrow("HubSpot refused the access token");
  });

  it("goes on without an object the token may not read, and keeps its files", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1], tickets: [5] },
      associations: { "contacts-tickets": { 1: [5] } },
      refused: ["tickets"],
    });
    const listing = await outlineOf(fake.fetchImpl).list();
    expect(listing.errors).toEqual([
      "HubSpot refused to read the pipelines of tickets: the access token lacks the scope tickets",
      "HubSpot refused to read the properties of tickets: the access token lacks the scope tickets",
    ]);
    expect(listing.warnings).toEqual([
      "2 list(s) could not be read from HubSpot; the snapshot keeps their earlier version",
    ]);
    expect(listing.items.some((item) => item.path.startsWith("tickets/"))).toBe(false);
    expect(listing.keep!("tickets/records-5.ndjson")).toBe(true);
    expect(listing.keep!("properties/tickets.json")).toBe(true);
    expect(listing.keep!("pipelines/tickets.json")).toBe(true);
    expect(listing.keep!("associations/contacts-tickets/from-1.ndjson")).toBe(true);
    expect(listing.keep!("contacts/records-1.ndjson")).toBe(false);
    expect(listing.keep!("pipelines/deals.json")).toBe(false);
    // No request for associations with tickets.
    expect(fake.calls.some((call) => call.includes("/tickets/batch/read"))).toBe(false);

    const nothing = fakeHubSpot({ records: {}, refused: [...ASSOCIATION_PAIRS.flat()] });
    await expect(outlineOf(nothing.fetchImpl).list()).rejects.toThrow(
      "No object could be read from HubSpot. HubSpot refused to read the properties of contacts: the access token lacks the scope crm.objects.contacts.read",
    );
  });

  it("reads every page of a record's associations", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1], emails: [11, 12, 13, 14, 15] },
      associations: { "contacts-emails": { 1: [15, 11, 13, 12, 14] } },
    });
    await outlineOf(fake.fetchImpl).list();
    const [line] = await lines(path.join(spoolDir(source.id), "associations/contacts-emails/from-1.ndjson"));
    expect((line as unknown as { to: { id: string }[] }).to.map((target) => target.id)).toEqual([
      "11",
      "12",
      "13",
      "14",
      "15",
    ]);
    expect(
      fake.calls.filter((call) => call === "GET /crm/v4/objects/contacts/1/associations/emails"),
    ).toHaveLength(2);
  });

  it("moves the files it is asked for from the spool into the copy, and removes the spool when closed", async () => {
    const fake = fakeHubSpot({ records: { contacts: [1, 2], companies: [7] } });
    const outline = outlineOf(fake.fetchImpl);
    const listing = await outline.list();
    const contacts = listing.items.find((item) => item.path === "contacts/records-1.ndjson")!;
    const spooled = await readFile(path.join(spoolDir(source.id), contacts.path), "utf8");
    const missing = { ...contacts, path: "contacts/records-99.ndjson" };
    expect(await outline.fetch([contacts, missing], root)).toEqual([
      { path: missing.path, message: "not in this run's export" },
    ]);
    // Only what was asked for is in the copy.
    expect((await readdir(root, { recursive: true })).sort()).toEqual([
      "contacts",
      "contacts/records-1.ndjson",
    ]);
    expect(await readFile(path.join(root, contacts.path), "utf8")).toBe(spooled);

    // A new list starts with an empty spool.
    await writeFile(path.join(spoolDir(source.id), "contacts/records-99.ndjson"), "left over\n");
    await outline.list();
    expect(await readdir(path.join(spoolDir(source.id), "contacts"))).toEqual(["records-1.ndjson"]);
    await outline.close!();
    await expect(stat(spoolDir(source.id))).rejects.toThrow();
  });

  it("tests the token with the account and one contact", async () => {
    const fake = fakeHubSpot({ records: { contacts: [1] } });
    const options = { fetchImpl: fake.fetchImpl, baseUrl: "https://api.hubapi.test" };
    expect(await testHubSpot(source, options)).toEqual({
      ok: true,
      message: "HubSpot answers for account 4711. Contacts can be read.",
      items: null,
      bytes: null,
      freeBytes: null,
    });
    const refused = fakeHubSpot({ records: { contacts: [1] }, refused: ["contacts"] });
    expect(await testHubSpot(source, { ...options, fetchImpl: refused.fetchImpl })).toMatchObject({
      ok: false,
      message: "HubSpot refused to list contacts: the access token lacks the scope crm.objects.contacts.read",
    });
  });

  it("reads the scopes of a refusal, and nothing else of it", () => {
    expect(
      missingScopes({
        errors: [{ context: { requiredGranularScopes: ["crm.objects.deals.read", "<script>"] } }],
      }),
    ).toEqual(["crm.objects.deals.read"]);
    expect(missingScopes({ message: "no" })).toEqual([]);
  });
});
