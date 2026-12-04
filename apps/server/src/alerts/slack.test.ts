import { afterEach, describe, expect, it, vi } from "vitest";
import { postSlackMessage, slackEscape } from "./slack";

const TOKEN = "xoxb-test-token";

function answer(body: unknown, status = 200) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("Slack messages", () => {
  it("posts the text to the ID with the token in the header only", async () => {
    const fetch = answer({ ok: true, ts: "1.2" });
    await postSlackMessage(TOKEN, "C0123456789", "*Backup failed: Tickets*");
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://slack.com/api/chat.postMessage");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    expect(JSON.parse(init.body as string)).toEqual({
      channel: "C0123456789",
      text: "*Backup failed: Tickets*",
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(init.body).not.toContain(TOKEN);
  });

  it("says what to do about Slack's error codes", async () => {
    answer({ ok: false, error: "not_in_channel" });
    await expect(postSlackMessage(TOKEN, "C0123456789", "x")).rejects.toThrow(
      "Invite the Slack app to the channel first",
    );
    answer({ ok: false, error: "invalid_auth" });
    await expect(postSlackMessage(TOKEN, "C0123456789", "x")).rejects.toThrow(
      "Slack refused the bot token: check SLACK_BOT_TOKEN",
    );
    answer({ ok: false, error: "fatal_error" });
    await expect(postSlackMessage(TOKEN, "C0123456789", "x")).rejects.toThrow("Slack refused: fatal_error");
  });

  it("does not repeat an answer that is not one of Slack's codes", async () => {
    answer({ ok: false, error: `token ${TOKEN} is wrong` }, 500);
    const error = await postSlackMessage(TOKEN, "C0123456789", "x").catch((caught: Error) => caught);
    expect(error).toEqual(new Error("Slack refused: HTTP 500"));
    answer("Too many requests", 429);
    await expect(postSlackMessage(TOKEN, "C0123456789", "x")).rejects.toThrow(
      "Slack asks to wait: try again in a minute",
    );
  });

  it("tells when Slack cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(postSlackMessage(TOKEN, "C0123456789", "x")).rejects.toThrow("Slack is not reachable");
  });

  it("escapes Slack's markup", () => {
    expect(slackEscape("<b> & <!channel>")).toBe("&lt;b&gt; &amp; &lt;!channel&gt;");
  });
});
