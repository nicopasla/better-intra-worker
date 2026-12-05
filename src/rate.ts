/**
 * Adaptive, header-driven rate limiter for the 42 API.
 *
 * 42 enforces limits per access token (secondly + hourly) and returns them in
 * the `x-secondly-ratelimit-*` / `x-hourly-ratelimit-*` response headers. We
 * space requests per token just enough to stay under the secondly limit and
 * adapt from the headers, so the worker self-tunes if the quota changes.
 */

import type { Env } from "./types";
import { recordApiCall, rateLimits, type ApiMeta } from "./metrics";

const DEFAULT_SECONDLY_LIMIT = 4;
const HOURLY_FLOOR = 100; // remaining below this → slow down to protect the hourly cap
const MIN_INTERVAL_MS = 50;
const MAX_INTERVAL_MS = 2000;
const MAX_RETRIES = 3;

/**
 * Identify the integration honestly so 42 can contact or allowlist it. Do not
 * impersonate a browser: a bot challenge is answered by 42, not worked around.
 */
export const INTRA_USER_AGENT = "Better Intra (+https://betterintra.com)";

export const intraHeaders = (extra?: HeadersInit): Record<string, string> => ({
  "User-Agent": INTRA_USER_AGENT,
  Accept: "application/json",
  ...((extra as Record<string, string>) || {}),
});

interface Bucket {
  nextAt: number;
  intervalMs: number;
}

const buckets = new Map<string, Bucket>();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Minimum gap between ANY outbound 42 request (across all tokens), so the cron
 * can't fan out a burst that trips the rate limits. The per-token limiter alone
 * allows different users to fire simultaneously.
 */
const EGRESS_MIN_INTERVAL_MS = 200;
let egressNextAt = 0;

async function gateEgress(): Promise<void> {
  const wait = egressNextAt - Date.now();
  if (wait > 0) await sleep(wait);
  egressNextAt = Date.now() + EGRESS_MIN_INTERVAL_MS;
}

const clamp = (ms: number): number =>
  Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, ms));

function bucketFor(token: string): Bucket {
  let bucket = buckets.get(token);
  if (!bucket) {
    bucket = {
      nextAt: 0,
      intervalMs: Math.ceil(1000 / DEFAULT_SECONDLY_LIMIT),
    };
    buckets.set(token, bucket);
  }
  return bucket;
}

/** Waits until this token's next request slot, then reserves it. */
export async function gate(token: string): Promise<void> {
  const bucket = bucketFor(token);
  const wait = bucket.nextAt - Date.now();
  if (wait > 0) await sleep(wait);
  bucket.nextAt = Date.now() + bucket.intervalMs;
}

function observe(token: string, res: Response): void {
  const bucket = bucketFor(token);
  const secondlyLimit = Number(res.headers.get("x-secondly-ratelimit-limit"));
  const secondlyRemaining = Number(
    res.headers.get("x-secondly-ratelimit-remaining"),
  );
  const hourlyRemaining = Number(
    res.headers.get("x-hourly-ratelimit-remaining"),
  );

  if (Number.isFinite(secondlyLimit) && secondlyLimit > 0) {
    bucket.intervalMs = clamp(Math.ceil(1000 / secondlyLimit));
  }
  if (secondlyRemaining === 0) {
    bucket.nextAt = Math.max(bucket.nextAt, Date.now() + bucket.intervalMs);
  }
  if (
    Number.isFinite(hourlyRemaining) &&
    hourlyRemaining > 0 &&
    hourlyRemaining < HOURLY_FLOOR
  ) {
    bucket.intervalMs = clamp(Math.max(bucket.intervalMs, 1000));
  }
}

/**
 * Fetch a 42 URL, spaced by the global egress gate, recording the call against
 * the requested call site (`meta.op`).
 */
export async function fetchIntra(
  env: Env,
  url: string,
  init: RequestInit = {},
  meta: ApiMeta = { op: "unknown" },
): Promise<Response> {
  const started = Date.now();
  const res = await egressFetch(url, init);
  recordApiCall(env, {
    op: meta.op,
    hash: meta.hash,
    scope: "app",
    status: res.status,
    ms: Date.now() - started,
    ...rateLimits(res.headers),
  });
  return res;
}

/** One gated outbound request, without metrics (callers own the recording). */
async function egressFetch(url: string, init: RequestInit): Promise<Response> {
  await gateEgress();
  return fetch(url, {
    ...init,
    headers: intraHeaders((init.headers as Record<string, string>) || {}),
  });
}

/**
 * `fetch` against the 42 API with `Authorization: Bearer <token>`, gated by the
 * per-token limiter and retrying up to {@link MAX_RETRIES} times on 429. A bot
 * challenge (403) is never retried.
 */
export async function intraFetch(
  env: Env,
  token: string,
  input: string,
  init: RequestInit = {},
  meta: ApiMeta = { op: "unknown" },
): Promise<Response> {
  const run = async (attempt: number): Promise<Response> => {
    await gate(token);
    const started = Date.now();
    const res = await egressFetch(input, {
      ...init,
      headers: {
        ...((init.headers as Record<string, string>) || {}),
        Authorization: `Bearer ${token}`,
      },
    });
    observe(token, res);
    recordApiCall(env, {
      op: meta.op,
      hash: meta.hash,
      scope: "user",
      status: res.status,
      ms: Date.now() - started,
      attempt,
      ...rateLimits(res.headers),
    });
    return res;
  };

  let res = await run(0);
  for (let attempt = 0; attempt < MAX_RETRIES && res.status === 429; attempt++) {
    const retryAfter = Number(res.headers.get("Retry-After"));
    const wait =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : bucketFor(token).intervalMs * (attempt + 2);
    await sleep(wait);
    res = await run(attempt + 1);
  }
  return res;
}
