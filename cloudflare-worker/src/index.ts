/**
 * CW-Slack-QuickLink — Cloudflare Worker entry.
 *
 * Routes:
 *   POST /slack/cw   Slack slash command handler
 *   GET  /health     Liveness + dependency probe
 *   GET  /version    Build info
 */

import { cwApiReachable, lookupTickets } from "./cw";
import { parseTickets } from "./parse";
import {
  buildBlockKitResponse,
  buildErrorResponse,
  buildHelpResponse,
  buildPlainResponse,
  verifySlackRequest,
} from "./slack";
import type { Env, LookupResult, SlackResponse } from "./types";

const DEFERRED_THRESHOLD_MS = 2000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function parseForm(body: string): Record<string, string> {
  const params = new URLSearchParams(body);
  const result: Record<string, string> = {};
  for (const [k, v] of params.entries()) result[k] = v;
  return result;
}

function isTeamAllowed(env: Env, teamId: string): boolean {
  if (!env.ALLOWED_TEAM_IDS) return true;
  const allowed = env.ALLOWED_TEAM_IDS.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(teamId);
}

/**
 * Deliver a Slack response, either inline (sync return) or deferred (POST to response_url).
 */
async function deliverDeferred(responseUrl: string, payload: SlackResponse): Promise<void> {
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("Failed to POST deferred response:", err);
  }
}

async function handleSlashCommand(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const startMs = Date.now();

  // Enforce form content type
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.includes("application/x-www-form-urlencoded")) {
    return json({ error: "invalid content type" }, 400);
  }

  const rawBody = await request.text();

  // Verify signature (requires raw body)
  const verified = await verifySlackRequest(request, rawBody, env);
  if (!verified) {
    return json({ error: "invalid signature" }, 403);
  }

  const form = parseForm(rawBody);
  const teamId = form.team_id ?? "";
  const userId = form.user_id ?? "";
  const text = form.text ?? "";
  const responseUrl = form.response_url ?? "";

  if (!isTeamAllowed(env, teamId)) {
    return json(buildErrorResponse("This workspace is not authorised to use /cw."));
  }

  const parsed = parseTickets(text);

  if (parsed.isHelp) {
    return json(buildHelpResponse());
  }

  if (parsed.tickets.length === 0) {
    const msg =
      parsed.invalid.length > 0
        ? `Couldn't parse ticket numbers from: ${parsed.invalid.join(", ")}. Try \`/cw help\`.`
        : "Usage: `/cw <ticket_number>`. Try `/cw help`.";
    return json(buildErrorResponse(msg));
  }

  const notes: string[] = [];
  if (parsed.truncated) {
    notes.push(`Only the first 10 of your tickets were looked up.`);
  }
  if (parsed.invalid.length > 0) {
    notes.push(`Skipped invalid: ${parsed.invalid.join(", ")}`);
  }

  // Decide whether we have enrichment available
  const canEnrich = !!(env.CW_API_URL && env.CW_PUBLIC_KEY && env.CW_PRIVATE_KEY && env.CW_COMPANY_ID);

  if (!canEnrich) {
    logInvocation({
      teamId,
      userId,
      tickets: parsed.tickets.length,
      cacheHits: 0,
      cwApiMs: 0,
      totalMs: Date.now() - startMs,
      deferred: false,
    });
    return json(buildPlainResponse(parsed.tickets, env.CW_BASE_URL));
  }

  // Race the lookups against the deferred threshold
  const cwStart = Date.now();
  const lookupPromise = lookupTickets(env, parsed.tickets);

  const race: Promise<LookupResult[] | "defer"> = Promise.race([
    lookupPromise,
    new Promise<"defer">((resolve) => setTimeout(() => resolve("defer"), DEFERRED_THRESHOLD_MS)),
  ]);

  const raced = await race;

  if (raced === "defer" && responseUrl) {
    // Send immediate ack, finish lookup in background, post to response_url
    ctx.waitUntil(
      (async () => {
        const results = await lookupPromise;
        const response = buildBlockKitResponse(results, env.CW_BASE_URL);
        if (notes.length > 0) {
          response.blocks?.unshift({
            type: "context",
            elements: [{ type: "mrkdwn", text: notes.join(" · ") }],
          });
        }
        await deliverDeferred(responseUrl, response);

        logInvocation({
          teamId,
          userId,
          tickets: parsed.tickets.length,
          cacheHits: results.filter((r) => r.cached).length,
          cwApiMs: Date.now() - cwStart,
          totalMs: Date.now() - startMs,
          deferred: true,
        });
      })()
    );

    // Return a minimal ack — Slack will replace with the deferred payload
    return json({
      response_type: "in_channel",
      text: `Looking up ${parsed.tickets.length} ticket${parsed.tickets.length === 1 ? "" : "s"}…`,
    });
  }

  // Fast path — lookups completed in time
  const results = raced as LookupResult[];
  const response = buildBlockKitResponse(results, env.CW_BASE_URL);
  if (notes.length > 0) {
    response.blocks?.unshift({
      type: "context",
      elements: [{ type: "mrkdwn", text: notes.join(" · ") }],
    });
  }

  logInvocation({
    teamId,
    userId,
    tickets: parsed.tickets.length,
    cacheHits: results.filter((r) => r.cached).length,
    cwApiMs: Date.now() - cwStart,
    totalMs: Date.now() - startMs,
    deferred: false,
  });

  return json(response);
}

interface InvocationLog {
  teamId: string;
  userId: string;
  tickets: number;
  cacheHits: number;
  cwApiMs: number;
  totalMs: number;
  deferred: boolean;
}

function logInvocation(data: InvocationLog): void {
  console.log(JSON.stringify({ event: "slash_cw", ...data }));
}

async function handleHealth(env: Env): Promise<Response> {
  const kvStart = Date.now();
  let kvReachable = false;
  try {
    await env.CW_TICKET_CACHE.get("healthcheck");
    kvReachable = true;
  } catch {
    kvReachable = false;
  }

  const cwReachable = await cwApiReachable(env);

  return json({
    status: kvReachable ? "ok" : "degraded",
    version: env.VERSION ?? "unknown",
    kv_reachable: kvReachable,
    kv_latency_ms: Date.now() - kvStart,
    cw_api_configured: !!(env.CW_API_URL && env.CW_PUBLIC_KEY),
    cw_api_reachable: cwReachable,
    timestamp: new Date().toISOString(),
  });
}

function handleVersion(env: Env): Response {
  return json({
    version: env.VERSION ?? "unknown",
    worker: "cw-slack-quicklink",
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/slack/cw") {
      return handleSlashCommand(request, env, ctx);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return handleHealth(env);
    }

    if (request.method === "GET" && url.pathname === "/version") {
      return handleVersion(env);
    }

    return new Response("Not found", { status: 404 });
  },
};
