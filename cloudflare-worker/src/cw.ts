/**
 * ConnectWise Manage REST API client with KV-backed caching.
 */

import type { CWTicketResponse, Env, LookupResult, TicketInfo } from "./types";

const CACHE_TTL_SECONDS = 300; // 5 minutes
const CW_FETCH_TIMEOUT_MS = 4000;

function base64(input: string): string {
  // Workers runtime provides btoa for Latin-1; use TextEncoder for safety
  return btoa(input);
}

function cwAuthHeader(env: Env): string | null {
  if (!env.CW_COMPANY_ID || !env.CW_PUBLIC_KEY || !env.CW_PRIVATE_KEY) {
    return null;
  }
  const creds = `${env.CW_COMPANY_ID}+${env.CW_PUBLIC_KEY}:${env.CW_PRIVATE_KEY}`;
  return `Basic ${base64(creds)}`;
}

function ticketUrl(env: Env, ticketNumber: string): string {
  // CW_BASE_URL is expected to be a complete prefix ending in `=` or `/`.
  // Don't add a separator — just concatenate.
  return `${env.CW_BASE_URL}${ticketNumber}`;
}

/**
 * Fetch ticket details from CW API with timeout.
 */
async function fetchTicketFromCW(
  env: Env,
  ticketNumber: string,
  authHeader: string
): Promise<TicketInfo | null> {
  if (!env.CW_API_URL) return null;

  const url =
    `${env.CW_API_URL.replace(/\/$/, "")}/service/tickets/${ticketNumber}` +
    `?fields=id,summary,status/name,company/name,priority/name,owner/name`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CW_FETCH_TIMEOUT_MS);

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: authHeader,
        clientId: env.CW_CLIENT_ID ?? env.CW_COMPANY_ID ?? "",
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!resp.ok) {
      console.log(`CW API ${ticketNumber} returned ${resp.status}`);
      return null;
    }

    const data = (await resp.json()) as CWTicketResponse;
    return {
      id: String(data.id),
      summary: data.summary ?? "",
      status: data.status?.name ?? "",
      company: data.company?.name ?? "",
      priority: data.priority?.name ?? "",
      owner: data.owner?.name ?? "",
      url: ticketUrl(env, ticketNumber),
    };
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
 * Look up a single ticket, checking KV cache first.
 */
async function lookupOne(env: Env, ticketNumber: string): Promise<LookupResult> {
  const cacheKey = `ticket:${ticketNumber}`;

  // Try cache
  try {
    const cached = await env.CW_TICKET_CACHE.get(cacheKey, "json");
    if (cached) {
      return {
        number: ticketNumber,
        info: cached as TicketInfo,
        cached: true,
      };
    }
  } catch (err) {
    console.warn("KV read failed:", err);
  }

  // No cache — hit the API if configured
  const authHeader = cwAuthHeader(env);
  if (!authHeader) {
    return {
      number: ticketNumber,
      info: null,
      cached: false,
    };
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

  // Write through to cache (fire and forget)
  try {
    await env.CW_TICKET_CACHE.put(cacheKey, JSON.stringify(info), {
      expirationTtl: CACHE_TTL_SECONDS,
    });
  } catch (err) {
    console.warn("KV write failed:", err);
  }

  return { number: ticketNumber, info, cached: false };
}

/**
 * Look up many tickets in parallel. Returns results in the same order as input.
 */
export async function lookupTickets(
  env: Env,
  ticketNumbers: string[]
): Promise<LookupResult[]> {
  return Promise.all(ticketNumbers.map((n) => lookupOne(env, n)));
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
      headers: {
        Authorization: authHeader,
        clientId: env.CW_CLIENT_ID ?? env.CW_COMPANY_ID ?? "",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(3000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}
