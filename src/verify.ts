/**
 * Check that a request came from Bundle (slash commands, interactivity, Events API, outgoing webhooks). Bundle signs
 * the way Slack does, with its own header names:
 *   X-Bundle-Request-Timestamp: <unix seconds>
 *   X-Bundle-Signature: v0=<hex HMAC-SHA256(signing secret, "v0:" + timestamp + ":" + raw body)>
 * Web Crypto only, so it runs on Node 20+, Workers, Deno, Bun and browsers.
 */
import { SignatureError } from "./errors.ts";

export const SIGNATURE_HEADER = "X-Bundle-Signature";
export const TIMESTAMP_HEADER = "X-Bundle-Request-Timestamp";

export interface VerifyRequestOptions {
  /** The app's signing secret (⋯ → Show signing secret), or the outgoing webhook's own secret. */
  signingSecret: string;
  /** The raw body exactly as received: verify before parsing it. */
  body: string | ArrayBuffer | Uint8Array;
  /** The request's headers (a Headers object or a plain record, as Node and frameworks give them). */
  headers: Headers | Record<string, string | string[] | undefined>;
  /** Oldest timestamp accepted, in seconds. Default 300 (5 minutes). */
  maxAgeSeconds?: number;
  /** For tests: the current time in ms. */
  now?: number;
}

const header = (h: VerifyRequestOptions["headers"], name: string): string | undefined => {
  if (h instanceof Headers) return h.get(name) ?? undefined;
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  const v = key === undefined ? undefined : h[key];
  return Array.isArray(v) ? v[0] : v;
};

const bytes = (b: VerifyRequestOptions["body"]) => (typeof b === "string" ? new TextEncoder().encode(b) : b instanceof Uint8Array ? b : new Uint8Array(b));

async function hmacHex(secret: string, parts: Uint8Array[]): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { data.set(p, at); at += p.length; }
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Throws SignatureError unless the request is signed by `signingSecret` within `maxAgeSeconds`. */
export async function verifyRequest(opts: VerifyRequestOptions): Promise<void> {
  const ts = header(opts.headers, TIMESTAMP_HEADER);
  const sig = header(opts.headers, SIGNATURE_HEADER);
  if (!ts || !sig) throw new SignatureError(`missing ${!ts ? TIMESTAMP_HEADER : SIGNATURE_HEADER} header`);
  const seconds = Number(ts);
  if (!Number.isInteger(seconds)) throw new SignatureError(`${TIMESTAMP_HEADER} is not a unix time`);
  const age = Math.abs((opts.now ?? Date.now()) / 1000 - seconds);
  if (age > (opts.maxAgeSeconds ?? 300)) throw new SignatureError("request timestamp is too old");
  const want = `v0=${await hmacHex(opts.signingSecret, [new TextEncoder().encode(`v0:${ts}:`), bytes(opts.body)])}`;
  if (!timingSafeEqual(want, sig)) throw new SignatureError("signature mismatch");
}

/** Same as verifyRequest, as a boolean. */
export async function isValidRequest(opts: VerifyRequestOptions): Promise<boolean> {
  try { await verifyRequest(opts); return true; } catch (err) { if (err instanceof SignatureError) return false; throw err; }
}

/** Signs a body the way Bundle does: for tests of your own endpoint. */
export async function signRequest(signingSecret: string, body: string, now = Date.now()): Promise<Record<string, string>> {
  const ts = String(Math.floor(now / 1000));
  return { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: `v0=${await hmacHex(signingSecret, [new TextEncoder().encode(`v0:${ts}:${body}`)])}` };
}
