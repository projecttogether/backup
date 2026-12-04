import { describe, expect, it } from "vitest";
import { errorLine, parseMissingPacks, redact, repositoryUrl } from "./restic";

describe("restic helpers", () => {
  it("builds the repository address", () => {
    expect(
      repositoryUrl({ endpoint: "https://fsn1.your-objectstorage.com/", bucket: "acme-backups", prefix: "" }),
    ).toBe("s3:https://fsn1.your-objectstorage.com/acme-backups");
    expect(repositoryUrl({ endpoint: "https://s3.example.org", bucket: "b", prefix: "backup/prod" })).toBe(
      "s3:https://s3.example.org/b/backup/prod",
    );
  });

  it("keeps secrets out of error messages", () => {
    expect(redact("Fatal: https://key:secret@s3.example.org failed")).toBe(
      "Fatal: https://***@s3.example.org failed",
    );
    expect(redact("password=hunter2 token: abc")).toBe("password=*** token: ***");
    expect(errorLine("repository 1234abcd opened\nFatal: wrong password or no key found\n", "x")).toBe(
      "Fatal: wrong password or no key found",
    );
    expect(errorLine("", "fallback")).toBe("fallback");
  });

  it("finds the pack files restic check reports missing", () => {
    const a = "c818e50418f451bcb3f5a095c61d0ac420de1c470ca6c496e418517f95339890";
    const b = "eb32f8ad388485efd951066256ca02900bece9624820db72a3d6b9428fa9d416";
    const output = [
      "load indexes",
      "check all packs",
      `pack ${a}: does not exist`,
      `pack ${b}: does not exist`,
      `pack ${a}: does not exist`,
      "Fatal: repository contains errors",
    ].join("\n");
    expect(parseMissingPacks(output)).toEqual([a, b]);
    expect(parseMissingPacks("no errors were found")).toEqual([]);
  });
});
