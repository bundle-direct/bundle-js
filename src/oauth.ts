/**
 * Installing an app in other workspaces (OAuth 2): build the authorize URL, check `state`, exchange the code.
 *
 *   const url = authorizeUrl({ clientId, scopes: ["chat:write"], redirectUri, state });
 *   …redirect back with ?code&state…
 *   const install = await exchangeCode({ clientId, clientSecret, code, redirectUri });
 *   // install.access_token (bxb-…) for install.team.id
 *
 * User tokens (`bxp-…`) act as the member who approved: ask with `userScopes`, read `install.authed_user`. Apps that
 * can't keep a secret (CLIs, desktop and mobile apps) use PKCE instead:
 *
 *   const { verifier, challenge } = await pkce();
 *   const url = authorizeUrl({ clientId, userScopes: ["search:read"], redirectUri, state, codeChallenge: challenge });
 *   const { authed_user } = await exchangeCode({ clientId, code, codeVerifier: verifier, redirectUri });
 *   // with token rotation on: refreshToken({ clientId, refreshToken: authed_user.refresh_token }) before expires_in
 */
import { DEFAULT_BASE_URL } from "./constants.ts";
import { WebClient, type WebClientOptions } from "./WebClient.ts";
import type { OauthV2AccessResponse } from "./generated/types.gen.ts";

export interface AuthorizeUrlOptions {
  clientId: string;
  /** Bot scopes, such as `chat:write`: the install gets a bot token (`bxb-…`). */
  scopes?: readonly string[];
  /** User scopes, such as `search:read`: the member who approves gets a user token (`bxp-…`). */
  userScopes?: readonly string[];
  /** One of the app's OAuth redirect URLs. */
  redirectUri: string;
  /** A random value you keep (a cookie, a session) and check on the way back. */
  state: string;
  /** PKCE: `challenge` from pkce(); then exchange the code with its `verifier` and no client secret. */
  codeChallenge?: string;
  /** Default https://app.bundle.direct. */
  baseUrl?: string;
}

export function authorizeUrl(o: AuthorizeUrlOptions): string {
  if (!o.scopes?.length && !o.userScopes?.length) throw new TypeError("authorizeUrl: pass scopes, userScopes or both");
  const url = new URL("/oauth/authorize", o.baseUrl ?? DEFAULT_BASE_URL);
  url.searchParams.set("client_id", o.clientId);
  if (o.scopes?.length) url.searchParams.set("scope", o.scopes.join(","));
  if (o.userScopes?.length) url.searchParams.set("user_scope", o.userScopes.join(","));
  url.searchParams.set("redirect_uri", o.redirectUri);
  url.searchParams.set("state", o.state);
  if (o.codeChallenge) {
    url.searchParams.set("code_challenge", o.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A random `state` (128 bits, URL-safe). */
export function newState(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** PKCE (RFC 7636, S256): a random `verifier` (256 bits) and its `challenge`, BASE64URL(SHA-256(verifier)). */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await codeChallenge(verifier) };
}

/** The S256 challenge for a verifier you made yourself. */
export async function codeChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export interface ExchangeCodeOptions extends WebClientOptions {
  clientId: string;
  /** The app's client secret; leave it out with PKCE (`codeVerifier`). */
  clientSecret?: string;
  /** `code` from the redirect: single use, valid 10 minutes. */
  code: string;
  /** PKCE: the `verifier` behind the authorize URL's `codeChallenge`. */
  codeVerifier?: string;
  /** The same redirect URL as in the authorize step. */
  redirectUri?: string;
}

/**
 * oauth.v2.access: the code → the bot token (`access_token`) and/or the member's user token (`authed_user`).
 * Throws BundleApiError (`invalid_code`, …).
 */
export function exchangeCode({ clientId, clientSecret, code, codeVerifier, redirectUri, ...options }: ExchangeCodeOptions): Promise<OauthV2AccessResponse> {
  if (!clientSecret && !codeVerifier) throw new TypeError("exchangeCode: pass clientSecret or codeVerifier");
  return new WebClient(undefined, options).oauth.v2.access({
    client_id: clientId,
    code,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    ...(redirectUri ? { redirect_uri: redirectUri } : {}),
  });
}

export interface RefreshTokenOptions extends WebClientOptions {
  clientId: string;
  /** Leave it out for a PKCE app. */
  clientSecret?: string;
  /** `bxr-…`: single use; the answer carries the next one. */
  refreshToken: string;
}

/** Token rotation: a refresh token → a new user token (`authed_user.access_token`) and the next refresh token. */
export function refreshToken({ clientId, clientSecret, refreshToken, ...options }: RefreshTokenOptions): Promise<OauthV2AccessResponse> {
  return new WebClient(undefined, options).oauth.v2.access({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
  });
}
