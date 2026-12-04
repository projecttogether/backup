import { describe, expect, it } from "vitest";
import { parseListLine, parseRcloneLog, rclone } from "./rclone";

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

  it("starts no rclone once the run is stopped", async () => {
    // Stopped during an awaited step before: no abort event comes any more.
    await expect(rclone(["version"], {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });
});
