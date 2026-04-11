/**
 * CW-Slack-QuickLink — Cloudflare Worker entry.
 *
 * Routes:
 *   POST /slack/cw   Slack slash command handler
 *   GET  /health     Liveness + dependency probe
 *   GET  /version    Build info
 *
 * Scheduled: every 5 minutes — warms the ticket cache with recent open tickets
 */

import { recordAudit } from "./audit";
import { cwApiReachable, lookupTickets, searchTickets, warmCache } from "./cw";
import { isIpAllowed, parseAllowlist } from "./ipcheck";
import { parseTickets } from "./parse";
import { checkRateLimit } from "./ratelimit";
import {
  buildBlockKitResponse,
  buildErrorResponse,
  buildHelpResponse,
  buildPlainResponse,
  buildRateLimitResponse,
  buildSearchResponse,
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
      "X-Content-Type-Options": "nosniff",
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
  const allowed = env.ALLOWED_TEAM_IDS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(teamId);
}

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

  // Optional IP allowlist (belt-and-braces on top of signature verification)
  const allowlist = parseAllowlist(env.SLACK_IP_ALLOWLIST);
  if (allowlist.length > 0) {
    const clientIp = request.headers.get("CF-Connecting-IP") ?? "";
    if (!isIpAllowed(clientIp, allowlist)) {
      console.warn(`Blocked request from IP ${clientIp} (not in allowlist)`);
      return json({ error: "forbidden" }, 403);
    }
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

  // Rate limit (cheap KV check — fails open on error)
  const rl = await checkRateLimit(env, teamId, userId);
  if (!rl.allowed) {
    recordAudit(env, {
      teamId,
      userId,
      command: "ratelimited",
      ticketCount: 0,
      cacheHits: 0,
      cwApiMs: 0,
      totalMs: Date.now() - startMs,
      deferred: false,
      rateLimited: true,
    });
    return json(buildRateLimitResponse(rl.retryAfterSeconds ?? 30));
  }

  const parsed = parseTickets(text);

  // Help
  if (parsed.kind === "help") {
    recordAudit(env, {
      teamId,
      userId,
      command: "help",
      ticketCount: 0,
      cacheHits: 0,
      cwApiMs: 0,
      totalMs: Date.now() - startMs,
      deferred: false,
      rateLimited: false,
    });
    return json(buildHelpResponse());
  }

  // Parse error
  if (parsed.kind === "error") {
    recordAudit(env, {
      teamId,
      userId,
      command: "invalid",
      ticketCount: 0,
      cacheHits: 0,
      cwApiMs: 0,
      totalMs: Date.now() - startMs,
      deferred: false,
      rateLimited: false,
    });
    return json(
      buildErrorResponse(
        parsed.errorMessage ?? "Invalid input. Try `/cw help`."
      )
    );
  }

  // Search
  if (parsed.kind === "search") {
    const cwStart = Date.now();
    const result = await searchTickets(env, parsed.searchQuery);
    const cwMs = Date.now() - cwStart;

    if (!result) {
      return json(
        buildErrorResponse(
          "Search requires CW API credentials. Ask your admin to set `CW_PUBLIC_KEY` and `CW_PRIVATE_KEY`."
        )
      );
    }

    recordAudit(env, {
      teamId,
      userId,
      command: "search",
      ticketCount: result.tickets.length,
      cacheHits: 0,
      cwApiMs: cwMs,
      totalMs: Date.now() - startMs,
      deferred: false,
      rateLimited: false,
    });
    return json(buildSearchResponse(result));
  }

  // Lookup path
  const notes: string[] = [];
  if (parsed.truncated) {
    notes.push("Only the first 10 of your tickets were looked up.");
  }
  if (parsed.invalid.length > 0) {
    notes.push(`Skipped invalid: ${parsed.invalid.join(", ")}`);
  }

  const canEnrich = !!(
    env.CW_API_URL &&
    env.CW_PUBLIC_KEY &&
    env.CW_PRIVATE_KEY &&
    env.CW_COMPANY_ID
  );

  if (!canEnrich) {
    recordAudit(env, {
      teamId,
      userId,
      command: "lookup",
      ticketCount: parsed.tickets.length,
      cacheHits: 0,
      cwApiMs: 0,
      totalMs: Date.now() - startMs,
      deferred: false,
      rateLimited: false,
    });
    return json(buildPlainResponse(parsed.tickets, env.CW_BASE_URL));
  }

  // SWR-enabled lookup — pass ctx.waitUntil for background refresh
  const cwStart = Date.now();
  const lookupPromise = lookupTickets(env, parsed.tickets, (p) => ctx.waitUntil(p));

  const raced: LookupResult[] | "defer" = await Promise.race([
    lookupPromise,
    new Promise<"defer">((resolve) =>
      setTimeout(() => resolve("defer"), DEFERRED_THRESHOLD_MS)
    ),
  ]);

  if (raced === "defer" && responseUrl) {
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

        recordAudit(env, {
          teamId,
          userId,
          command: "lookup",
          ticketCount: parsed.tickets.length,
          cacheHits: results.filter((r) => r.cached).length,
          cwApiMs: Date.now() - cwStart,
          totalMs: Date.now() - startMs,
          deferred: true,
          rateLimited: false,
        });
      })()
    );

    return json({
      response_type: "in_channel",
      text: `Looking up ${parsed.tickets.length} ticket${parsed.tickets.length === 1 ? "" : "s"}…`,
    });
  }

  const results = raced as LookupResult[];
  const response = buildBlockKitResponse(results, env.CW_BASE_URL);
  if (notes.length > 0) {
    response.blocks?.unshift({
      type: "context",
      elements: [{ type: "mrkdwn", text: notes.join(" · ") }],
    });
  }

  recordAudit(env, {
    teamId,
    userId,
    command: "lookup",
    ticketCount: parsed.tickets.length,
    cacheHits: results.filter((r) => r.cached).length,
    cwApiMs: Date.now() - cwStart,
    totalMs: Date.now() - startMs,
    deferred: false,
    rateLimited: false,
  });

  return json(response);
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
    audit_enabled: !!env.CW_AUDIT,
    ip_allowlist_active: parseAllowlist(env.SLACK_IP_ALLOWLIST).length > 0,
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

  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const limit = env.WARM_CACHE_COUNT ? parseInt(env.WARM_CACHE_COUNT, 10) : 20;
    ctx.waitUntil(
      (async () => {
        const warmed = await warmCache(env, limit);
        console.log(
          JSON.stringify({
            event: "cache_warm",
            scheduled_time: event.scheduledTime,
            warmed_count: warmed,
          })
        );
      })()
    );
  },
};
