import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../core/crypto";
import { GMAIL_SCOPE } from "@backup/shared/api/sources";
import { GmailClient, gmailOutline, serviceAccountAssertion, testGmail } from "./gmail";
import type { ServiceAccountKey, SourceRow } from "./service";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const key: ServiceAccountKey = {
  type: "service_account",
  client_email: "backups@project.iam.gserviceaccount.com",
  client_id: "112233445566778899",
  private_key: privateKey,
  private_key_id: "k1",
};

const ADA = "ada@example.org";
const GRACE = "grace@example.org";
const RECEIVED = Date.UTC(2026, 10, 2, 9, 30);

type Mailbox = {
  messages: Record<string, Buffer>;
  labels: { id: string; name: string; type: string; messageIds: string[] }[];
  total?: number;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const claimsOf = (assertion: string) =>
  JSON.parse(Buffer.from(assertion.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

/** A stand-in for Google's token endpoint and the Gmail API; message lists come 2 per page. */
function fakeGmail(options: {
  mailboxes: Record<string, Mailbox>;
  /** Sign-ins Google refuses, by user. */
  refuse?: Record<string, { error: string; error_description: string }>;
  /** Messages Gmail answers with 429 once. */
  throttle?: string[];
}) {
  const calls: string[] = [];
  const throttled = new Set<string>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === "https://oauth2.googleapis.com/token") {
      expect(init?.method).toBe("POST");
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      const claims = claimsOf(form.get("assertion")!);
      expect(claims).toMatchObject({ iss: key.client_email, scope: GMAIL_SCOPE });
      const user = String(claims.sub);
      calls.push(`token ${user}`);
      const refusal = options.refuse?.[user];
      if (refusal) return json(refusal, refusal.error === "unauthorized_client" ? 401 : 400);
      return json({ access_token: `token-${user}`, expires_in: 3599, token_type: "Bearer" });
    }
    const user = new Headers(init?.headers).get("authorization")?.replace(/^Bearer token-/, "") ?? "";
    const mailbox = options.mailboxes[user];
    if (!mailbox || !url.pathname.startsWith("/gmail/v1/users/me/")) return json({}, 401);
    const route = url.pathname.slice("/gmail/v1/users/me".length);
    calls.push(`${user} GET ${route}${url.search}`);
    if (route === "/profile") {
      return json({ emailAddress: user, messagesTotal: mailbox.total ?? 0, historyId: "1" });
    }
    if (route === "/labels") {
      return json({ labels: mailbox.labels.map(({ id, name, type }) => ({ id, name, type })) });
    }
    if (route === "/messages") {
      expect(url.searchParams.get("maxResults")).toBe("500");
      expect(url.searchParams.get("includeSpamTrash")).toBe("false");
      const label = url.searchParams.get("labelIds");
      const ids = label
        ? (mailbox.labels.find((item) => item.id === label)?.messageIds ?? [])
        : Object.keys(mailbox.messages);
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const page = ids.slice(start, start + 2);
      return json({
        // Gmail leaves out `messages` when there are none.
        ...(page.length > 0 ? { messages: page.map((id) => ({ id, threadId: id })) } : {}),
        ...(start + 2 < ids.length ? { nextPageToken: String(start + 2) } : {}),
        resultSizeEstimate: ids.length,
      });
    }
    const message = /^\/messages\/([^/]+)$/.exec(route);
    if (message) {
      const id = message[1]!;
      expect(url.searchParams.get("format")).toBe("raw");
      if (options.throttle?.includes(id) && !throttled.has(id)) {
        throttled.add(id);
        return json({ error: { code: 429 } }, 429, { "retry-after": "3" });
      }
      const raw = mailbox.messages[id];
      if (!raw) return json({ error: { code: 404, message: "Requested entity was not found." } }, 404);
      return json({ id, raw: raw.toString("base64url"), internalDate: String(RECEIVED), sizeEstimate: 10 });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const source = (users: string[]) =>
  ({
    id: "22222222-2222-4222-8222-222222222222",
    config: { users },
    secrets: { serviceAccountKey: encryptSecret(JSON.stringify(key)) },
  }) as unknown as SourceRow;

const waits: number[] = [];
const wait = async (ms: number) => {
  waits.push(ms);
};

const outlineOf = (users: string[], fetchImpl: typeof fetch) =>
  gmailOutline(source(users), {
    signal: new AbortController().signal,
    log: async () => undefined,
    fetchImpl,
    wait,
  });

const mailboxes = (): Record<string, Mailbox> => ({
  [ADA]: {
    messages: {
      m1: Buffer.from("From: grace@example.org\r\nSubject: Hello\r\n\r\nHi Ada\r\n"),
      m2: Buffer.from([0xfb, 0xff, 0xfe, 0x0d, 0x0a]),
      m3: Buffer.from("Subject: Minutes\r\n\r\n…\r\n"),
      m4: Buffer.from("Subject: Draft\r\n\r\n"),
      m5: Buffer.from("Subject: Invoice\r\n\r\n"),
    },
    labels: [
      { id: "UNREAD", name: "UNREAD", type: "system", messageIds: ["m5"] },
      { id: "INBOX", name: "INBOX", type: "system", messageIds: ["m2", "m1", "m5"] },
      { id: "SPAM", name: "SPAM", type: "system", messageIds: ["s1"] },
      { id: "TRASH", name: "TRASH", type: "system", messageIds: ["t1"] },
      { id: "CATEGORY_SOCIAL", name: "CATEGORY_SOCIAL", type: "system", messageIds: ["m1"] },
      { id: "Label_7", name: "Projects/Board", type: "user", messageIds: ["m3", "m1"] },
    ],
    total: 7,
  },
  [GRACE]: { messages: {}, labels: [{ id: "INBOX", name: "INBOX", type: "system", messageIds: [] }] },
});

describe("Gmail", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "backups-gmail-"));
    waits.length = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("signs the JWT bearer grant as the user, RS256 with the service account key", () => {
    const now = Date.UTC(2026, 11, 4, 10, 0, 0, 500);
    const assertion = serviceAccountAssertion(key, ADA, GMAIL_SCOPE, now);
    const [header, claims, signature] = assertion.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: "k1",
    });
    const iat = Math.floor(now / 1000);
    expect(claimsOf(assertion)).toEqual({
      iss: "backups@project.iam.gserviceaccount.com",
      sub: ADA,
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp: iat + 3600,
    });
    const signed = Buffer.from(`${header}.${claims}`);
    expect(verify("sha256", signed, publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(
      verify("sha256", Buffer.from(`${header}.${claims}x`), publicKey, Buffer.from(signature, "base64url")),
    ).toBe(false);
  });

  it("keeps each user's token until shortly before it expires", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    let now = Date.UTC(2026, 11, 4, 10);
    const client = new GmailClient(key, { fetchImpl: fake.fetchImpl, now: () => now });
    expect(await client.token(ADA)).toBe(`token-${ADA}`);
    expect(await client.token(ADA)).toBe(`token-${ADA}`);
    expect(await client.token(GRACE)).toBe(`token-${GRACE}`);
    now += 50 * 60_000;
    await client.token(ADA);
    expect(fake.calls.filter((call) => call.startsWith("token"))).toEqual([`token ${ADA}`, `token ${GRACE}`]);
    now += 6 * 60_000;
    await client.token(ADA);
    expect(fake.calls.filter((call) => call.startsWith("token"))).toEqual([
      `token ${ADA}`,
      `token ${GRACE}`,
      `token ${ADA}`,
    ]);
  });

  it("lists each mailbox's messages page by page, and its labels as one file", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list();
    expect(listing.warnings).toEqual([]);
    expect(listing.errors).toEqual([]);
    expect(listing.items.map((item) => item.path).sort()).toEqual([
      `${ADA}/labels.json`,
      `${ADA}/messages/m1.eml`,
      `${ADA}/messages/m2.eml`,
      `${ADA}/messages/m3.eml`,
      `${ADA}/messages/m4.eml`,
      `${ADA}/messages/m5.eml`,
      `${GRACE}/labels.json`,
    ]);
    // Three pages of two.
    expect(
      fake.calls.filter((call) => call.startsWith(`${ADA} GET /messages?`) && !call.includes("labelIds")),
    ).toHaveLength(3);
    expect(listing.items.find((item) => item.path === `${ADA}/messages/m3.eml`)).toEqual({
      path: `${ADA}/messages/m3.eml`,
      version: "m3",
      size: null,
      modTime: null,
    });

    // Labels without spam, trash and categories, sorted, so the file changes only with the labels.
    const labels = listing.items.find((item) => item.path === `${ADA}/labels.json`)!;
    expect(JSON.parse(String(labels.content))).toEqual({
      labels: [
        { id: "INBOX", name: "INBOX", type: "system", messageIds: ["m1", "m2", "m5"] },
        { id: "Label_7", name: "Projects/Board", type: "user", messageIds: ["m1", "m3"] },
        { id: "UNREAD", name: "UNREAD", type: "system", messageIds: ["m5"] },
      ],
    });
    expect(labels.version).toBe(createHash("sha256").update(String(labels.content)).digest("hex"));
    expect(labels.size).toBe(Buffer.byteLength(String(labels.content)));
    expect(fake.calls.some((call) => /labelIds=(SPAM|TRASH|CATEGORY_SOCIAL)/.test(call))).toBe(false);
    const again = await outlineOf([ADA, GRACE], fake.fetchImpl).list();
    expect(again.items.find((item) => item.path === `${ADA}/labels.json`)!.version).toBe(labels.version);

    // One sign-in per user and run.
    expect(fake.calls.filter((call) => call.startsWith("token")).sort()).toEqual([
      `token ${ADA}`,
      `token ${ADA}`,
      `token ${GRACE}`,
      `token ${GRACE}`,
    ]);
  });

  it("keeps the folder of a mailbox it could not list, and fails when it could list none", async () => {
    const refused = { error: "invalid_grant", error_description: "Invalid email or User ID" };
    const fake = fakeGmail({ mailboxes: mailboxes(), refuse: { [GRACE]: refused } });
    const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list();
    expect(listing.errors).toEqual([`${GRACE}: Not a user of the Workspace`]);
    expect(listing.warnings).toEqual([
      "1 mailbox could not be listed; the snapshot keeps their earlier backup",
    ]);
    expect(listing.items.some((item) => item.path.startsWith(`${GRACE}/`))).toBe(false);
    expect(listing.keep!(`${GRACE}/messages/m9.eml`)).toBe(true);
    expect(listing.keep!(`${GRACE}/labels.json`)).toBe(true);
    expect(listing.keep!(`${ADA}/messages/m9.eml`)).toBe(false);
    // A mailbox no longer in the source leaves the copy; earlier snapshots keep it.
    expect(listing.keep!("old@example.org/labels.json")).toBe(false);

    const none = fakeGmail({ mailboxes: mailboxes(), refuse: { [ADA]: refused, [GRACE]: refused } });
    // The run's error reaches the server's logs: no addresses in it.
    await expect(outlineOf([ADA, GRACE], none.fetchImpl).list()).rejects.toThrow(
      /^No mailbox could be listed: Not a user of the Workspace$/,
    );
  });

  it("fails at once, saying what to set up, when the delegation or its scope is missing", async () => {
    const missing = {
      error: "unauthorized_client",
      error_description: "Client is unauthorized to retrieve access tokens using this method.",
    };
    const fake = fakeGmail({ mailboxes: mailboxes(), refuse: { [ADA]: missing, [GRACE]: missing } });
    const message =
      "Google refused the service account: allow its client ID the scope https://www.googleapis.com/auth/gmail.readonly under domain-wide delegation";
    await expect(outlineOf([ADA, GRACE], fake.fetchImpl).list()).rejects.toThrow(message);
    expect(await testGmail(source([ADA, GRACE]), { fetchImpl: fake.fetchImpl, wait })).toMatchObject({
      ok: false,
      message,
    });
  });

  it("downloads messages as .eml files, waits when Gmail asks to, and reports messages gone", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes(), throttle: ["m2"] });
    const outline = outlineOf([ADA, GRACE], fake.fetchImpl);
    const listing = await outline.list();
    const wanted = listing.items.filter((item) => /m[12]\.eml$/.test(item.path));
    const gone = { path: `${ADA}/messages/m404.eml`, version: "m404", size: null, modTime: null };
    fake.calls.length = 0;

    expect(await outline.fetch([...wanted, gone], root)).toEqual([
      { path: gone.path, message: "no longer in the mailbox" },
    ]);
    // base64url, not base64: these bytes encode with "-" and "_".
    expect(await readFile(path.join(root, ADA, "messages", "m2.eml"))).toEqual(mailboxes()[ADA]!.messages.m2);
    expect(await readFile(path.join(root, ADA, "messages", "m1.eml"), "utf8")).toContain("Subject: Hello");
    expect((await stat(path.join(root, ADA, "messages", "m1.eml"))).mtimeMs).toBe(RECEIVED);
    // Only the requested files, no temporary ones.
    expect((await readdir(path.join(root, ADA, "messages"))).sort()).toEqual(["m1.eml", "m2.eml"]);
    expect(waits).toEqual([3000]);
    expect(fake.calls.filter((call) => call.includes("/messages/m2"))).toHaveLength(2);
  });

  it("tests every mailbox and counts their messages", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    const result = await testGmail(source([ADA, GRACE]), { fetchImpl: fake.fetchImpl, wait });
    expect(result).toMatchObject({
      ok: true,
      message: "Gmail answers for 2 mailboxes. Spam and trash are not backed up.",
      items: 7,
      bytes: null,
    });
    expect(typeof result.freeBytes).toBe("number");

    const refused = fakeGmail({
      mailboxes: mailboxes(),
      refuse: { [GRACE]: { error: "invalid_grant", error_description: "Invalid email or User ID" } },
    });
    expect(await testGmail(source([ADA, GRACE]), { fetchImpl: refused.fetchImpl, wait })).toMatchObject({
      ok: false,
      message: `${GRACE}: Not a user of the Workspace`,
      items: null,
    });
  });
});
