import { describe, expect, it } from "vitest";
import { slackIdSchema } from "./notifications";

describe("the Slack ID of the alerts", () => {
  it("takes a channel or member ID as Slack shows it, or nothing", () => {
    expect(slackIdSchema.parse(" C0123456789 ")).toBe("C0123456789");
    expect(slackIdSchema.parse("u024be7lh")).toBe("U024BE7LH");
    expect(slackIdSchema.parse("W0123ABCD")).toBe("W0123ABCD");
    expect(slackIdSchema.parse(" ")).toBe("");
  });

  it("refuses names and links", () => {
    for (const id of ["#backups", "@ada", "backups", "C01", "https://slack.com/archives/C0123456789"]) {
      expect(slackIdSchema.safeParse(id).error?.issues[0]?.message, id).toBe(
        "Enter a Slack channel or member ID, e.g. C0123456789",
      );
    }
  });
});
