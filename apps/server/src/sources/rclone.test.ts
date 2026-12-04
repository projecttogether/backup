import { describe, expect, it } from "vitest";
import { localName, parseListLine, parseRcloneLog, rclone, remoteName } from "./rclone";

describe("rclone", () => {
  it("tells errors about single items from rclone's summaries and from general errors", () => {
    const log = [
      '{"level":"notice","msg":"hello"}',
      '{"level":"error","msg":"Failed to copy: googleapi: Error 403: cannotDownloadFile","object":"a/b.pdf"}',
      '{"level":"error","msg":"Attempt 3/3 failed with 1 errors and: googleapi: Error 403: cannotDownloadFile"}',
      '{"level":"critical","msg":"Failed to sync: googleapi: Error 403: cannotDownloadFile"}',
      '{"level":"notice","msg":"Duplicate object found in source - ignoring","object":"Board/minutes.docx"}',
      '{"level":"critical","msg":"Failed to create file system: token https://user:secret@x invalid"}',
      '{"level":"error","msg":"error reading source root directory: googleapi: Error 403","object":"Board"}',
      // rclone 1.76 after an item error: about the copy (an Fs), not about an item.
      '{"level":"error","msg":"not deleting files as there were IO errors","object":"Local file system at /data/staging/s1","objectType":"*local.Fs"}',
      '{"level":"error","msg":"not deleting directories as there were IO errors","object":"Local file system at /data/staging/s1","objectType":"*local.Fs"}',
      "",
    ].join("\n");
    expect(parseRcloneLog(log)).toEqual({
      errors: [
        {
          message: "Failed to copy: googleapi: Error 403: cannotDownloadFile",
          object: "a/b.pdf",
          kind: "item",
        },
        {
          message: "Attempt 3/3 failed with 1 errors and: googleapi: Error 403: cannotDownloadFile",
          object: null,
          kind: "summary",
        },
        {
          message: "Failed to sync: googleapi: Error 403: cannotDownloadFile",
          object: null,
          kind: "summary",
        },
        {
          message: "Failed to create file system: token https://***@x invalid",
          object: null,
          kind: "general",
        },
        // A folder that could not be listed: its copy may be old, so the whole copy fails.
        {
          message: "error reading source root directory: googleapi: Error 403",
          object: "Board",
          kind: "general",
        },
        {
          message: "not deleting files as there were IO errors",
          object: "Local file system at /data/staging/s1",
          kind: "summary",
        },
        {
          message: "not deleting directories as there were IO errors",
          object: "Local file system at /data/staging/s1",
          kind: "summary",
        },
      ],
      duplicates: ["Board/minutes.docx"],
    });
  });

  it("keeps the cause of an error after a long URL", () => {
    // rclone 1.76 when Google refuses the service account's sign-in.
    const query = `alt=json&corpora=drive&driveId=d1&fields=${"files%28id%2Cname%29%2C".repeat(30)}&pageSize=1000`;
    const msg = `error listing: couldn't list directory: Get "https://www.googleapis.com/drive/v3/files?${query}": oauth2: cannot fetch token: 401 Unauthorized\nResponse: {\n  "error": "unauthorized_client",\n  "error_description": "Client is unauthorized to retrieve access tokens using this method."\n}`;
    const log = JSON.stringify({ level: "error", msg, object: "" });
    expect(parseRcloneLog(log).errors).toEqual([
      {
        message:
          'error listing: couldn\'t list directory: Get "https://www.googleapis.com/drive/v3/files": oauth2: cannot fetch token: *** Unauthorized Response: { "error": "unauthorized_client", "error_description": "Client is unauthorized to retrieve access tokens using this method." }',
        object: null,
        kind: "general",
      },
    ]);
  });

  it("reads rclone's listing line by line", () => {
    expect(parseListLine("[")).toBeNull();
    expect(parseListLine("]")).toBeNull();
    expect(
      parseListLine(
        '{"Path":"a/b/two, \\"quoted\\".txt","Name":"two","Size":8,"ModTime":"2026-12-04T08:42:47.055000000Z","IsDir":false},',
      ),
    ).toEqual({
      path: 'a/b/two, "quoted".txt',
      size: 8,
      modTime: "2026-12-04T08:42:47.055000000Z",
      isDir: false,
    });
    expect(
      parseListLine('{"Path":"a","Size":-1,"ModTime":"2026-12-04T08:42:47Z","IsDir":true}'),
    ).toMatchObject({
      isDir: true,
      size: -1,
    });
    // A line that is not an entry ends the listing: never go on with a part of it.
    expect(() => parseListLine('{"Name":"x"}')).toThrow();
    expect(() => parseListLine("{broken")).toThrow();
  });

  it("names local files as rclone writes them: control characters as they are", () => {
    // Listed by rclone 1.76 → written by it into a local folder.
    const names: [string, string][] = [
      ["a\u240ab", "a\nb"],
      ["a\u2409b\u240dc", "a\tb\rc"],
      ["a\u2401b\u241fc", "a\u0001b\u001fc"],
      ["a\u2421b", "a\u007fb"],
      ["a\u201b\u240ab", "a\u240ab"],
      ["a\u2400b", "a\u2400b"],
      ["a\uff0fb", "a\uff0fb"],
      ["\uff0e", "\uff0e"],
      ["a\u201b\u201bb", "a\u201b\u201bb"],
      ["Board/minutes \u{1F4C4}.docx", "Board/minutes \u{1F4C4}.docx"],
    ];
    for (const [listed, local] of names) {
      expect(localName(listed)).toBe(local);
      expect(remoteName(local)).toBe(listed);
    }
    expect(parseListLine('{"Path":"a\u240ab","Size":1,"ModTime":"2026-11-01T10:00:00Z"}')?.path).toBe("a\nb");
  });

  it("starts no rclone once the run is stopped", async () => {
    // Stopped during an awaited step before: no abort event comes any more.
    await expect(rclone(["version"], {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });
});
