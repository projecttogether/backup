import { describe, expect, it } from "vitest";
import { driveConfigSchema, githubConfigSchema, notionConfigSchema } from "./sources";

describe("the GitHub source's repositories", () => {
  it("takes owner/name or a pasted address, each repository once", () => {
    expect(
      githubConfigSchema.parse({
        repositories: [" https://github.com/acme/site.git ", "Acme/Site", "acme/tools/", "acme-labs/a_b.c"],
      }),
    ).toEqual({ organization: null, repositories: ["acme/site", "acme/tools", "acme-labs/a_b.c"] });
  });

  it("takes an organization by its name or address instead, and then no repositories", () => {
    for (const organization of [
      "acme-labs",
      " https://github.com/acme-labs ",
      "https://github.com/acme-labs/",
      "https://github.com/orgs/acme-labs/repositories",
    ]) {
      expect(githubConfigSchema.parse({ organization, repositories: ["acme/site"] })).toEqual({
        organization: "acme-labs",
        repositories: [],
      });
    }
    expect(githubConfigSchema.parse({ organization: "acme" })).toEqual({
      organization: "acme",
      repositories: [],
    });
    const wrong = githubConfigSchema.safeParse({ organization: "acme labs" });
    expect(wrong.error!.issues[0]).toMatchObject({
      path: ["organization"],
      message: "Enter the organization's name as in its address, e.g. acme",
    });
    // A repository's address is not the organization's: backing up all of it was not meant.
    for (const organization of ["acme/site", "https://github.com/acme/site"]) {
      expect(githubConfigSchema.safeParse({ organization }).error!.issues[0]).toMatchObject({
        path: ["organization"],
        message:
          "Enter only the organization, e.g. acme. For single repositories, choose Selected repositories.",
      });
    }
    expect(githubConfigSchema.safeParse({ organization: null }).error!.issues[0]).toMatchObject({
      path: ["repositories"],
      message: "Add at least one repository",
    });
  });

  it("refuses what GitHub does not allow", () => {
    for (const repository of [
      "acme",
      "acme/",
      "-acme/site",
      "acme/si te",
      "acme/..",
      "a/b/c",
      "acme_x/site",
    ]) {
      const result = githubConfigSchema.safeParse({ repositories: [repository] });
      expect(result.success, repository).toBe(false);
      expect(result.error!.issues[0]!.path).toEqual(["repositories", 0]);
    }
    expect(githubConfigSchema.safeParse({ repositories: ["acme"] }).error!.issues[0]!.message).toBe(
      "acme: use owner/name, e.g. acme/website",
    );
    expect(githubConfigSchema.safeParse({ repositories: [] }).error!.issues[0]!.message).toBe(
      "Add at least one repository",
    );
  });
});

describe("the files a source skips", () => {
  const drive = { subject: "backup@example.org", scope: { type: "all_shared_drives" } };

  it("takes file types and folders as people type them", () => {
    expect(
      driveConfigSchema.parse({
        ...drive,
        skip: {
          videos: true,
          fileTypes: [" .PSD ", "*.Iso", "tar.gz"],
          folders: [" / Marketing / Raw footage /", "Archive"],
          largerThan: 1024,
        },
      }).skip,
    ).toEqual({
      videos: true,
      fileTypes: ["psd", "iso", "tar.gz"],
      folders: ["Marketing/Raw footage", "Archive"],
      largerThan: 1024,
    });
  });

  it("skips nothing unless told, also for a source saved before", () => {
    expect(driveConfigSchema.parse(drive).skip).toEqual({
      videos: false,
      fileTypes: [],
      folders: [],
      largerThan: null,
    });
    expect(notionConfigSchema.parse({})).toEqual({ skip: { videos: false, fileTypes: [] } });
  });

  it("refuses what is no file type, folder or size", () => {
    for (const skip of [
      { fileTypes: ["a/b"] },
      { fileTypes: ["*"] },
      { fileTypes: ["x".repeat(21)] },
      { folders: ["/"] },
      { folders: ["a/../b"] },
      { largerThan: 0 },
      { largerThan: Number.NaN },
      { largerThan: 1.5 },
    ]) {
      expect(driveConfigSchema.safeParse({ ...drive, skip }).success, JSON.stringify(skip)).toBe(false);
    }
    expect(
      driveConfigSchema.safeParse({ ...drive, skip: { largerThan: Number.NaN } }).error!.issues[0]!.message,
    ).toBe("Enter a size, such as 2");
  });
});
