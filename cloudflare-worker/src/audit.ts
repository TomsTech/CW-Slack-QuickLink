/**
 * Audit logging via Cloudflare Analytics Engine.
 *
 * One datapoint per invocation. Queryable via the CF Analytics Engine API
 * or shown in dashboards.
 *
 * Gracefully no-ops if the AE binding is not configured.
 */

import type { Env } from "./types";

export interface AuditEvent {
  teamId: string;
  userId: string;
  command: string; // "lookup" | "search" | "help" | "invalid" | "ratelimited"
  ticketCount: number;
  cacheHits: number;
  cwApiMs: number;
  totalMs: number;
  deferred: boolean;
  rateLimited: boolean;
}

export function recordAudit(env: Env, event: AuditEvent): void {
  // Always emit structured console log (picked up by Workers Logs)
  console.log(JSON.stringify({ event: "audit", ...event }));

  // Also write to Analytics Engine if the binding exists
  if (!env.CW_AUDIT) return;

  try {
    env.CW_AUDIT.writeDataPoint({
      blobs: [event.teamId, event.userId, event.command],
      doubles: [
        event.ticketCount,
        event.cacheHits,
        event.cwApiMs,
        event.totalMs,
        event.deferred ? 1 : 0,
        event.rateLimited ? 1 : 0,
      ],
      indexes: [event.teamId],
    });
  } catch (err) {
    console.warn("Failed to write audit datapoint:", err);
  }
}
