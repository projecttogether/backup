import { describe, expect, it } from "vitest";
import { packKey, parseVersions } from "./objects";

describe("lost pack files", () => {
  const id = "c818e50418f451bcb3f5a095c61d0ac420de1c470ca6c496e418517f95339890";

  it("finds a pack file where restic stores it", () => {
    expect(packKey("", id)).toBe(`data/c8/${id}`);
    expect(packKey("/team/backups/", id)).toBe(`team/backups/data/c8/${id}`);
  });

  it("reads the stored versions of the file, newest first, without delete markers", () => {
    const key = `team/data/c8/${id}`;
    const xml = `<ListVersionsResult>
      <DeleteMarker><Key>${key}</Key><VersionId>marker</VersionId><IsLatest>true</IsLatest><LastModified>2026-11-24T03:31:22.094Z</LastModified></DeleteMarker>
      <Version><Key>${key}</Key><VersionId>older</VersionId><IsLatest>false</IsLatest><LastModified>2026-11-20T10:00:00.000Z</LastModified><Size>10</Size></Version>
      <Version><Key>${key}</Key><VersionId>newer</VersionId><IsLatest>false</IsLatest><LastModified>2026-11-23T22:10:50.567Z</LastModified><Size>15981</Size></Version>
      <Version><Key>${key}x</Key><VersionId>other</VersionId><IsLatest>true</IsLatest><LastModified>2026-11-25T00:00:00.000Z</LastModified><Size>1</Size></Version>
    </ListVersionsResult>`;
    expect(parseVersions(xml, key)).toEqual([
      { versionId: "newer", lastModified: "2026-11-23T22:10:50.567Z" },
      { versionId: "older", lastModified: "2026-11-20T10:00:00.000Z" },
    ]);
  });
});
