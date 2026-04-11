/**
 * KV-backed sliding window rate limiter.
 *
 * Per-user and per-team buckets. Each bucket is an array of epoch-millisecond
 * timestamps for requests inside the window. Expired entries are dropped on read.
 */

import type { Env } from "./types";

const WINDOW_MS = 60 * 1000; // 1 minute window
const PER_USER_LIMIT = 20; // 20 requests / user / minute
const PER_TEAM_LIMIT = 200; // 200 requests / workspace / minute
const KV_TTL_SECONDS = 120; // keep entries around briefly after window closes

export interface RateLimitResult {
  allowed: boolean;
  reason?: "user" | "team";
  retryAfterSeconds?: number;
}

async function checkBucket(
  env: Env,
  key: string,
  limit: number,
  now: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  try {
    const raw = await env.CW_TICKET_CACHE.get(key);
    const prior: number[] = raw ? (JSON.parse(raw) as number[]) : [];
    const cutoff = now - WINDOW_MS;
    const recent = prior.filter((t) => t > cutoff);

    if (recent.length >= limit) {
      const oldest = recent[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    recent.push(now);
    await env.CW_TICKET_CACHE.put(key, JSON.stringify(recent), {
      expirationTtl: KV_TTL_SECONDS,
    });
    return { allowed: true, retryAfterSeconds: 0 };
  } catch (err) {
    // Fail open — rate limiter availability shouldn't break the command
    console.warn("Rate limit check failed:", err);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export async function checkRateLimit(
  env: Env,
  teamId: string,
  userId: string
): Promise<RateLimitResult> {
  const now = Date.now();

  const userResult = await checkBucket(env, `rl:u:${teamId}:${userId}`, PER_USER_LIMIT, now);
  if (!userResult.allowed) {
    return {
      allowed: false,
      reason: "user",
      retryAfterSeconds: userResult.retryAfterSeconds,
    };
  }

  const teamResult = await checkBucket(env, `rl:t:${teamId}`, PER_TEAM_LIMIT, now);
  if (!teamResult.allowed) {
    return {
      allowed: false,
      reason: "team",
      retryAfterSeconds: teamResult.retryAfterSeconds,
    };
  }

  return { allowed: true };
}
