/**
 * Slack request verification (HMAC-SHA256 via Web Crypto) and Block Kit builders.
 */

import type { Env, LookupResult, SearchResult, SlackBlock, SlackResponse } from "./types";

const TIMESTAMP_WINDOW_SECONDS = 60 * 5;

/**
 * Constant-time comparison of two equal-length Uint8Arrays.
 * Workers runtime lacks crypto.timingSafeEqual so we implement manually.
 */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.toLowerCase().replace(/^v0=/, "");
  if (clean.length % 2 !== 0) return new Uint8Array(0);
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function computeSignature(secret: string, basestring: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(basestring));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Verify the Slack request signature.
 *
 * Accepts both SLACK_SIGNING_SECRET and SLACK_SIGNING_SECRET_OLD if set,
 * to support zero-downtime secret rotation.
 */
export async function verifySlackRequest(
  request: Request,
  rawBody: string,
  env: Env
): Promise<boolean> {
  const timestamp = request.headers.get("X-Slack-Request-Timestamp") ?? "";
  const slackSig = request.headers.get("X-Slack-Signature") ?? "";

  if (!timestamp || !slackSig) return false;

  const ts = parseInt(timestamp, 10);
  if (Number.isNaN(ts)) return false;

  // Replay protection
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > TIMESTAMP_WINDOW_SECONDS) return false;

  const basestring = `v0:${timestamp}:${rawBody}`;

  const secrets = [env.SLACK_SIGNING_SECRET, env.SLACK_SIGNING_SECRET_OLD].filter(
    (s): s is string => !!s
  );

  if (secrets.length === 0) {
    console.warn("No signing secrets configured - rejecting all requests");
    return false;
  }

  const providedBytes = hexToBytes(slackSig);
  if (providedBytes.length === 0) return false;

  for (const secret of secrets) {
    const expectedHex = await computeSignature(secret, basestring);
    const expectedBytes = hexToBytes(expectedHex);
    if (constantTimeEqual(providedBytes, expectedBytes)) {
      return true;
    }
  }

  return false;
}

/**
 * Map CW status strings to emoji for at-a-glance scanning.
 */
function statusEmoji(status: string): string {
  const s = status.toLowerCase();
  if (s.includes("new")) return "🆕";
  if (s.includes("progress") || s.includes("working")) return "🔄";
  if (s.includes("schedule") || s.includes("pending")) return "⏸";
  if (s.includes("closed") || s.includes("resolved") || s.includes("complete")) return "✅";
  if (s.includes("escalat") || s.includes("urgent")) return "🔥";
  if (s.includes("waiting") || s.includes("hold")) return "⏳";
  return "📋";
}

/**
 * Build a plain-text Slack response (fallback when CW API unavailable).
 */
export function buildPlainResponse(tickets: string[], baseUrl: string): SlackResponse {
  const links = tickets.map((num) => {
    const url = `${baseUrl}${num}`;
    return `<${url}|#${num}>`;
  });

  return {
    response_type: "in_channel",
    text: links.join("  "),
  };
}

/**
 * Build a rich Block Kit response for one or more tickets.
 */
export function buildBlockKitResponse(
  results: LookupResult[],
  baseUrl: string
): SlackResponse {
  const blocks: SlackBlock[] = [];
  const count = results.length;

  // Header
  blocks.push({
    type: "header",
    text: {
      type: "plain_text",
      text: count === 1 ? "ConnectWise ticket" : `${count} ConnectWise tickets`,
      emoji: true,
    },
  });

  for (const result of results) {
    const { number, info } = result;
    const linkUrl = info?.url ?? `${baseUrl}${number}`;

    if (!info) {
      // Fallback block for a ticket we couldn't enrich
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `<${linkUrl}|*#${number}*>${result.error ? `\n_${result.error}_` : ""}`,
        },
      });
      blocks.push({ type: "divider" });
      continue;
    }

    const emoji = statusEmoji(info.status);
    const headline = `${emoji} <${linkUrl}|*#${info.id}*> — ${info.summary}`;

    const fields: SlackBlock[] = [];
    if (info.status) {
      fields.push({
        type: "mrkdwn",
        text: `*Status*\n${info.status}`,
      });
    }
    if (info.company) {
      fields.push({
        type: "mrkdwn",
        text: `*Company*\n${info.company}`,
      });
    }
    if (info.priority) {
      fields.push({
        type: "mrkdwn",
        text: `*Priority*\n${info.priority}`,
      });
    }
    if (info.owner) {
      fields.push({
        type: "mrkdwn",
        text: `*Assigned*\n${info.owner}`,
      });
    }

    const block: SlackBlock = {
      type: "section",
      text: { type: "mrkdwn", text: headline },
    };
    if (fields.length > 0) {
      block.fields = fields;
    }
    blocks.push(block);
    blocks.push({ type: "divider" });
  }

  // Remove trailing divider
  if (blocks[blocks.length - 1]?.type === "divider") {
    blocks.pop();
  }

  // Context footer
  const cachedCount = results.filter((r) => r.cached).length;
  const staleCount = results.filter((r) => r.stale).length;
  const ts = new Date().toISOString().substring(11, 16); // HH:MM UTC
  const contextParts = [`Looked up at ${ts} UTC`];
  if (cachedCount > 0) {
    const staleSuffix = staleCount > 0 ? ` (${staleCount} refreshing)` : "";
    contextParts.push(`${cachedCount} from cache${staleSuffix}`);
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: contextParts.join(" · "),
      },
    ],
  });

  return {
    response_type: "in_channel",
    blocks,
    // Fallback text for notifications and older clients
    text: results
      .map((r) => (r.info ? `#${r.info.id}: ${r.info.summary}` : `#${r.number}`))
      .join(" · "),
  };
}

/**
 * Build an ephemeral help response.
 */
export function buildHelpResponse(): SlackResponse {
  return {
    response_type: "ephemeral",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*CW Quick Link*\nConvert ConnectWise ticket numbers into clickable Slack links.",
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*Usage:*\n" +
            "`/cw 1234567` — one ticket\n" +
            "`/cw 123 456 789` — multiple tickets (up to 10)\n" +
            "`/cw #123 CW456 cw-789` — any format accepted\n" +
            "`/cw search network outage` — fuzzy-search ticket summaries\n" +
            "`/cw help` — show this help",
        },
      },
    ],
  };
}

/**
 * Build a search results response (ephemeral to avoid channel noise).
 */
export function buildSearchResponse(result: SearchResult): SlackResponse {
  if (result.tickets.length === 0) {
    return {
      response_type: "ephemeral",
      text: `No tickets found matching "${result.query}".`,
    };
  }

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `${result.tickets.length} result${result.tickets.length === 1 ? "" : "s"} for "${result.query}"`,
        emoji: true,
      },
    },
  ];

  for (const t of result.tickets) {
    const emoji = statusEmoji(t.status);
    const lines: string[] = [
      `${emoji} <${t.url}|*#${t.id}*> — ${t.summary}`,
    ];
    const meta: string[] = [];
    if (t.status) meta.push(t.status);
    if (t.company) meta.push(t.company);
    if (t.priority) meta.push(t.priority);
    if (meta.length > 0) {
      lines.push(`_${meta.join(" · ")}_`);
    }

    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: lines.join("\n") },
    });
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `Only you can see this · Click any ticket to open in ConnectWise`,
      },
    ],
  });

  return {
    response_type: "ephemeral",
    blocks,
    text: result.tickets.map((t) => `#${t.id}: ${t.summary}`).join(" · "),
  };
}

/**
 * Build a rate-limit response.
 */
export function buildRateLimitResponse(retryAfterSeconds: number): SlackResponse {
  return {
    response_type: "ephemeral",
    text: `You're running commands too fast. Please wait ${retryAfterSeconds}s and try again.`,
  };
}

/**
 * Build an ephemeral error response.
 */
export function buildErrorResponse(text: string): SlackResponse {
  return {
    response_type: "ephemeral",
    text,
  };
}
