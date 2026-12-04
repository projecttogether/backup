import { describe, expect, it } from "vitest";
import { githubConfigSchema } from "./sources";

describe("the GitHub source's repositories", () => {
  it("takes owner/name or a pasted address, each repository once", () => {
    expect(
      githubConfigSchema.parse({
        repositories: [" https://github.com/acme/site.git ", "Acme/Site", "acme/tools/", "acme-labs/a_b.c"],
      }),
    ).toEqual({ repositories: ["acme/site", "acme/tools", "acme-labs/a_b.c"] });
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
