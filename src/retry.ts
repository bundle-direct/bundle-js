/**
 * Retries and rate limits, as a `fetch` the generated client calls through (same policy as @slack/web-api):
 *  - 429: wait `Retry-After` seconds and try again, unless `rejectRateLimitedCalls`;
 *  - 5xx and network errors: exponential backoff with jitter;
 *  - anything else is answered at once.
 */
import { RateLimitedError, RequestError } from "./errors.ts";

export interface RetryOptions {
  /** Retries after the first try. Default 3; 0 turns retries off. */
  retries?: number;
  /** First backoff, in ms; doubles each retry. Default 500. */
  minTimeout?: number;
  /** Longest backoff, in ms. Default 30 000. */
  maxTimeout?: number;
  /** Add up to 100% random jitter to each backoff. Default true. */
  randomize?: boolean;
}

export const RetryPolicies = {
  /** No retries at all. */
  none: { retries: 0 },
  /** Default: 3 retries, 0.5 s → 30 s. */
  fewRetries: { retries: 3 },
  /** For background jobs: 10 retries, about 30 minutes in all. */
  tenRetriesInAboutThirtyMinutes: { retries: 10, minTimeout: 1_000, maxTimeout: 5 * 60_000 },
} satisfies Record<string, RetryOptions>;

export interface FetchPolicy {
  fetch?: typeof fetch;
  retryConfig?: RetryOptions;
  /** Throw `RateLimitedError` on 429 instead of waiting. Default false. */
  rejectRateLimitedCalls?: boolean;
  /** Called when the API rate limits a call, before the client waits. */
  onRateLimited?: (info: { retryAfter: number; url: string }) => void;
  /** Abort a single attempt after this many ms. Default none. */
  timeout?: number;
}

const sleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });

/** Seconds from a `Retry-After` header (seconds or an HTTP date); 1 when absent or unreadable. */
export function retryAfterSeconds(headers: Headers, now = Date.now()): number {
  const v = headers.get("retry-after");
  if (!v) return 1;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : 1;
}

/** A `fetch` with Bundle's retry and rate-limit policy around `policy.fetch` (default: the global one). */
export function retryingFetch(policy: FetchPolicy = {}): typeof fetch {
  const base = policy.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const { retries = 3, minTimeout = 500, maxTimeout = 30_000, randomize = true } = policy.retryConfig ?? {};
  const backoff = (attempt: number) => {
    const ms = Math.min(maxTimeout, minTimeout * 2 ** attempt);
    return randomize ? ms * (1 + Math.random()) : ms;
  };

  return async (input, init) => {
    const request = new Request(input, init);
    for (let attempt = 0; ; attempt++) {
      const signal = policy.timeout ? AbortSignal.any([request.signal, AbortSignal.timeout(policy.timeout)]) : request.signal;
      let res: Response;
      try {
        res = await base(new Request(request.clone(), { signal }));
      } catch (err) {
        if (request.signal.aborted) throw err;
        if (attempt >= retries) throw new RequestError(err);
        await sleep(backoff(attempt), request.signal);
        continue;
      }
      if (res.status === 429) {
        const retryAfter = retryAfterSeconds(res.headers);
        policy.onRateLimited?.({ retryAfter, url: request.url });
        if (policy.rejectRateLimitedCalls || attempt >= retries) throw new RateLimitedError(retryAfter, new URL(request.url).pathname.replace(/^\/api\//, ""));
        await res.body?.cancel();
        await sleep(retryAfter * 1000, request.signal);
        continue;
      }
      if (res.status >= 500 && attempt < retries) {
        await res.body?.cancel();
        await sleep(backoff(attempt), request.signal);
        continue;
      }
      return res;
    }
  };
}
