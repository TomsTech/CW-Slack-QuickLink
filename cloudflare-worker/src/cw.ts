/**
 * ConnectWise Manage REST API client with KV-backed caching.
 *
 * Uses stale-while-revalidate (SWR) caching:
 *   - Fresh window:  0-300s   → serve from cache, no refresh
 *   - Stale window:  300-900s → serve from cache immediately AND trigger
 *                               background refresh via waitUntil
 *   - Expired:       >900s    → fetch synchronously
 */

import type {
  CachedTicket,
  CWTicketResponse,
  Env,
  LookupResult,
  SearchResult,
  TicketInfo,
} from "./types";

const FRESH_MS = 5 * 60 * 1000; // 5 minutes — cache considered fresh
const STALE_MS = 15 * 60 * 1000; // 15 minutes — stale but usable
const KV_TTL_SECONDS = 20 * 60; // 20 minutes KV retention
const CW_FETCH_TIMEOUT_MS = 4000;

const TICKET_FIELDS = "id,summary,status/name,company/name,priority/name,owner/name";

function base64(input: string): string {
  return btoa(input);
}

function cwAuthHeader(env: Env): string | null {
  if (!env.CW_COMPANY_ID || !env.CW_PUBLIC_KEY || !env.CW_PRIVATE_KEY) {
    return null;
  }
  const creds = `${env.CW_COMPANY_ID}+${env.CW_PUBLIC_KEY}:${env.CW_PRIVATE_KEY}`;
  return `Basic ${base64(creds)}`;
}

function cwHeaders(env: Env, authHeader: string): Record<string, string> {
  return {
    Authorization: authHeader,
    clientId: env.CW_CLIENT_ID ?? env.CW_COMPANY_ID ?? "",
    Accept: "application/json",
  };
}

function ticketUrl(env: Env, ticketNumber: string | number): string {
  return `${env.CW_BASE_URL}${ticketNumber}`;
}

function infoFromResponse(env: Env, data: CWTicketResponse): TicketInfo {
  return {
    id: String(data.id),
    summary: data.summary ?? "",
    status: data.status?.name ?? "",
    company: data.company?.name ?? "",
    priority: data.priority?.name ?? "",
    owner: data.owner?.name ?? "",
    url: ticketUrl(env, data.id),
  };
}

/**
 * Fetch one ticket's full details from CW API.
 */
async function fetchTicketFromCW(
  env: Env,
  ticketNumber: string,
  authHeader: string
): Promise<TicketInfo | null> {
  if (!env.CW_API_URL) return null;

  const url =
    `${env.CW_API_URL.replace(/\/$/, "")}/service/tickets/${ticketNumber}` +
    `?fields=${TICKET_FIELDS}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CW_FETCH_TIMEOUT_MS);

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: cwHeaders(env, authHeader),
      signal: controller.signal,
    });

    if (!resp.ok) {
      console.log(`CW API ${ticketNumber} returned ${resp.status}`);
      return null;
    }

    const data = (await resp.json()) as CWTicketResponse;
    return infoFromResponse(env, data);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      console.log(`CW API ${ticketNumber} timed out`);
    } else {
      console.error(`CW API ${ticketNumber} error:`, err);
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Write a ticket to the cache with the current timestamp.
 */
async function writeCache(
  env: Env,
  ticketNumber: string,
  info: TicketInfo
): Promise<void> {
  const entry: CachedTicket = { info, fetchedAt: Date.now() };
  try {
    await env.CW_TICKET_CACHE.put(`ticket:${ticketNumber}`, JSON.stringify(entry), {
      expirationTtl: KV_TTL_SECONDS,
    });
  } catch (err) {
    console.warn("KV write failed:", err);
  }
}

/**
 * Read a ticket from the cache. Returns null if absent or JSON corrupt.
 */
async function readCache(env: Env, ticketNumber: string): Promise<CachedTicket | null> {
  try {
    return await env.CW_TICKET_CACHE.get<CachedTicket>(`ticket:${ticketNumber}`, "json");
  } catch (err) {
    console.warn("KV read failed:", err);
    return null;
  }
}

/**
 * Look up a single ticket with stale-while-revalidate semantics.
 *
 * @param revalidate A callback for scheduling a background refresh when we
 *                   return stale data. Usually `ctx.waitUntil(p)`.
 */
export async function lookupOne(
  env: Env,
  ticketNumber: string,
  revalidate?: (promise: Promise<unknown>) => void
): Promise<LookupResult> {
  const cached = await readCache(env, ticketNumber);

  if (cached) {
    const age = Date.now() - cached.fetchedAt;
    if (age < FRESH_MS) {
      return { number: ticketNumber, info: cached.info, cached: true };
    }
    if (age < STALE_MS) {
      // Serve stale, refresh in background
      const authHeader = cwAuthHeader(env);
      if (authHeader && revalidate) {
        revalidate(
          (async () => {
            const fresh = await fetchTicketFromCW(env, ticketNumber, authHeader);
            if (fresh) await writeCache(env, ticketNumber, fresh);
          })()
        );
      }
      return { number: ticketNumber, info: cached.info, cached: true, stale: true };
    }
  }

  // No cache or fully expired — fetch synchronously
  const authHeader = cwAuthHeader(env);
  if (!authHeader) {
    return { number: ticketNumber, info: null, cached: false };
  }

  const info = await fetchTicketFromCW(env, ticketNumber, authHeader);
  if (!info) {
    return {
      number: ticketNumber,
      info: null,
      cached: false,
      error: "Ticket lookup unavailable",
    };
  }

  await writeCache(env, ticketNumber, info);
  return { number: ticketNumber, info, cached: false };
}

/**
 * Parallel lookup of many tickets with SWR support.
 */
export async function lookupTickets(
  env: Env,
  ticketNumbers: string[],
  revalidate?: (promise: Promise<unknown>) => void
): Promise<LookupResult[]> {
  return Promise.all(ticketNumbers.map((n) => lookupOne(env, n, revalidate)));
}

/**
 * Fuzzy search tickets by summary text. Returns up to `limit` matches.
 */
export async function searchTickets(
  env: Env,
  query: string,
  limit = 5
): Promise<SearchResult | null> {
  if (!env.CW_API_URL) return null;
  const authHeader = cwAuthHeader(env);
  if (!authHeader) return null;

  // Sanitise the query for inclusion in an OData-style conditions string.
  // CW uses single-quoted strings; escape any single quotes the user typed.
  const safeQuery = query.replace(/'/g, "''");
  const conditions = `summary contains '${safeQuery}'`;
  const url =
    `${env.CW_API_URL.replace(/\/$/, "")}/service/tickets` +
    `?conditions=${encodeURIComponent(conditions)}` +
    `&pageSize=${limit}` +
    `&orderBy=${encodeURIComponent("id desc")}` +
    `&fields=${TICKET_FIELDS}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CW_FETCH_TIMEOUT_MS);

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: cwHeaders(env, authHeader),
      signal: controller.signal,
    });

    if (!resp.ok) {
      console.log(`CW search for "${query}" returned ${resp.status}`);
      return { query, tickets: [], totalMatches: 0 };
    }

    const data = (await resp.json()) as CWTicketResponse[];
    const tickets = data.map((d) => infoFromResponse(env, d));

    // Warm the cache with the results for free
    for (const t of tickets) {
      await writeCache(env, t.id, t);
    }

    return { query, tickets, totalMatches: tickets.length };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      console.log(`CW search for "${query}" timed out`);
    } else {
      console.error(`CW search error:`, err);
    }
    return { query, tickets: [], totalMatches: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Warm the cache with the N most recent open tickets. Called by a cron trigger.
 */
export async function warmCache(env: Env, limit = 20): Promise<number> {
  if (!env.CW_API_URL) return 0;
  const authHeader = cwAuthHeader(env);
  if (!authHeader) return 0;

  const conditions = "closedFlag=false";
  const url =
    `${env.CW_API_URL.replace(/\/$/, "")}/service/tickets` +
    `?conditions=${encodeURIComponent(conditions)}` +
    `&pageSize=${limit}` +
    `&orderBy=${encodeURIComponent("id desc")}` +
    `&fields=${TICKET_FIELDS}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CW_FETCH_TIMEOUT_MS * 2);

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: cwHeaders(env, authHeader),
      signal: controller.signal,
    });

    if (!resp.ok) {
      console.log(`Cache warm returned ${resp.status}`);
      return 0;
    }

    const data = (await resp.json()) as CWTicketResponse[];
    const tickets = data.map((d) => infoFromResponse(env, d));

    for (const t of tickets) {
      await writeCache(env, t.id, t);
    }

    return tickets.length;
  } catch (err) {
    console.error("Cache warm failed:", err);
    return 0;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Check if CW API is reachable (for /health endpoint).
 */
export async function cwApiReachable(env: Env): Promise<boolean> {
  if (!env.CW_API_URL) return false;
  const authHeader = cwAuthHeader(env);
  if (!authHeader) return false;

  try {
    const resp = await fetch(`${env.CW_API_URL.replace(/\/$/, "")}/system/info`, {
      method: "GET",
      headers: cwHeaders(env, authHeader),
      signal: AbortSignal.timeout(3000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}
