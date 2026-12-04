/*
 * Alerts in Slack: chat.postMessage with the bot token of the server
 * (SLACK_BOT_TOKEN) to the channel or member ID that admins saved. The token
 * goes only in the request's header; errors name Slack's code, never the token.
 */

const POST_MESSAGE = "https://slack.com/api/chat.postMessage";

const TOKEN_REFUSED = "Slack refused the bot token: check SLACK_BOT_TOKEN";

/** What to do about Slack's error codes (docs.slack.dev, chat.postMessage). */
const REASONS: Record<string, string> = {
  channel_not_found:
    "Slack knows no channel or member with this ID, or the app is not in the channel: invite it",
  not_in_channel: "Invite the Slack app to the channel first",
  is_archived: "The channel is archived",
  messages_tab_disabled: "The Slack app has no Messages tab: turn it on under App Home",
  restricted_action: "The workspace does not let the app post in this channel",
  missing_scope: "The Slack app needs the scope chat:write",
  invalid_auth: TOKEN_REFUSED,
  not_authed: TOKEN_REFUSED,
  account_inactive: TOKEN_REFUSED,
  token_revoked: TOKEN_REFUSED,
  token_expired: TOKEN_REFUSED,
  ratelimited: "Slack asks to wait: try again in a minute",
};

/** Slack's markup: only &, < and > have a meaning of their own in plain text. */
export function slackEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Posts a message; throws an error with a short, plain message when Slack did not take it. */
export async function postSlackMessage(token: string, channel: string, text: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(POST_MESSAGE, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(
      (error as { name?: string }).name === "TimeoutError"
        ? "Slack did not answer within 15 seconds"
        : "Slack is not reachable",
      { cause: error },
    );
  }
  const answer = (await response.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
  if (response.ok && answer?.ok === true) return;
  // Slack's codes are short snake_case words; anything else is not repeated.
  const code =
    typeof answer?.error === "string" && /^[a-z_]{1,64}$/.test(answer.error)
      ? answer.error
      : response.status === 429
        ? "ratelimited"
        : `HTTP ${response.status}`;
  throw new Error(REASONS[code] ?? `Slack refused: ${code}`);
}
