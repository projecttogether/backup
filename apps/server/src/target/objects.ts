import { createHash } from "node:crypto";
import { blocks, bucketClient, tag, type Bucket } from "./bucket";

/*
 * Lost pack files, put back from the bucket's earlier versions. restic names
 * a pack file after the SHA-256 of its content, so a version whose content
 * has that hash is exactly the file the repository's index expects. A
 * versioned bucket (with Object Lock) keeps a deleted file as such a version
 * until its lifecycle rule removes it.
 */

export type RepositoryBucket = Bucket & { prefix: string };

/** A stored version of an object (not a delete marker). */
export type ObjectVersion = { versionId: string; lastModified: string };

const REQUEST_TIMEOUT_MS = 120_000;

const xmlText = (value: string) =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** The bucket key of a pack file in restic's default layout: `<prefix>/data/<first two hex digits>/<id>`. */
export function packKey(prefix: string, packId: string): string {
  const folder = prefix.replace(/^\/+|\/+$/g, "");
  return `${folder ? `${folder}/` : ""}data/${packId.slice(0, 2)}/${packId}`;
}

/** The stored versions of exactly `key` in a ListObjectVersions answer, newest first; delete markers left out. */
export function parseVersions(xml: string, key: string): ObjectVersion[] {
  return blocks(xml, "Version")
    .filter((block) => xmlText(tag(block, "Key") ?? "") === key)
    .map((block) => ({
      versionId: tag(block, "VersionId") ?? "",
      lastModified: tag(block, "LastModified") ?? "",
    }))
    .filter((version) => version.versionId !== "")
    .sort((a, b) => (a.lastModified < b.lastModified ? 1 : -1));
}

function objectUrl(base: string, key: string, query?: Record<string, string>) {
  const path = key.split("/").map(encodeURIComponent).join("/");
  return `${base}/${path}${query ? `?${new URLSearchParams(query).toString()}` : ""}`;
}

function failure(what: string, response: Response, body: string) {
  return new Error(`${what}: ${tag(body, "Code") ?? `HTTP ${response.status}`}`);
}

/**
 * Puts each lost pack file back from its newest earlier version whose
 * content matches its name. Returns the packs put back and the ones the
 * bucket keeps no matching version of.
 */
export async function restoreLostPacks(
  target: RepositoryBucket,
  packIds: string[],
  signal?: AbortSignal,
): Promise<{ restored: string[]; notFound: string[] }> {
  const { client, base } = bucketClient(target);
  const timed = () =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const restored: string[] = [];
  const notFound: string[] = [];
  for (const packId of packIds) {
    signal?.throwIfAborted();
    const key = packKey(target.prefix, packId);
    const listing = await client.fetch(
      `${base}?${new URLSearchParams({ versions: "", prefix: key }).toString()}`,
      {
        signal: timed(),
      },
    );
    const listed = await listing.text();
    if (!listing.ok) throw failure("The bucket's earlier versions could not be listed", listing, listed);
    let found = false;
    for (const version of parseVersions(listed, key)) {
      const response = await client.fetch(objectUrl(base, key, { versionId: version.versionId }), {
        signal: timed(),
      });
      if (!response.ok)
        throw failure("An earlier version could not be read", response, await response.text());
      const content = new Uint8Array(await response.arrayBuffer());
      if (createHash("sha256").update(content).digest("hex") !== packId) continue;
      // Object Lock asks for Content-MD5 on every upload.
      const put = await client.fetch(objectUrl(base, key), {
        method: "PUT",
        body: content,
        headers: { "Content-MD5": createHash("md5").update(content).digest("base64") },
        signal: timed(),
      });
      if (!put.ok) throw failure("A lost data file could not be put back", put, await put.text());
      found = true;
      break;
    }
    (found ? restored : notFound).push(packId);
  }
  return { restored, notFound };
}
