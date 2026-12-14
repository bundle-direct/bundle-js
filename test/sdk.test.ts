import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  AgentClient, authorizeUrl, BundleApiError, codeChallenge, pkce, refreshToken, ErrorCode, exchangeCode, HttpError, IncomingWebhook, isValidRequest, RateLimitedError, RequestError, retryAfterSeconds,
  SDK_VERSION, signRequest, verifyRequest, WebClient,
} from "../src/index.ts";

type Call = { url: string; method: string; headers: Headers; body: string };

/** A fake API: records requests, answers from a queue. */
function fakeFetch(...answers: Array<Response | (() => Response) | Error>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
    const next = answers.shift();
    if (next === undefined) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const fast = { retryConfig: { minTimeout: 1, maxTimeout: 2, randomize: false } };

describe("WebClient", () => {
  it("calls methods as client.group.method with the bot token, JSON body and user agent", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true, channel: "C1", ts: "1.2", message: { text: "hi" } }));
    const client = new WebClient("bxb-test", { fetch, baseUrl: "https://api.test" });
    const res = await client.chat.postMessage({ channel: "C1", text: "hi" });
    expect(res.ts).toBe("1.2");
    expect(calls[0]!.url).toBe("https://api.test/api/chat.postMessage");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer bxb-test");
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.headers.get("user-agent")).toBe(`bundle-sdk-js/${SDK_VERSION}`);
    expect(JSON.parse(calls[0]!.body)).toEqual({ channel: "C1", text: "hi" });
  });

  it("lets one call use another token", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true }));
    await new WebClient("bxb-a", { fetch }).auth.test({ token: "bxb-b" });
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer bxb-b");
    expect(JSON.parse(calls[0]!.body)).toEqual({});
  });

  it("throws BundleApiError on ok:false, with needed/provided", async () => {
    const { fetch } = fakeFetch(json({ ok: false, error: "missing_scope", needed: "chat:write", provided: "commands" }));
    const err = await new WebClient("t", { fetch }).chat.postMessage({ channel: "C", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(BundleApiError);
    expect(err.code).toBe(ErrorCode.PlatformError);
    expect(err.error).toBe("missing_scope");
    expect(err.needed).toBe("chat:write");
    expect(err.message).toContain("chat.postMessage failed: missing_scope");
  });

  it("reads ok:false from an error status too (401 invalid_auth)", async () => {
    const { fetch } = fakeFetch(json({ ok: false, error: "invalid_auth" }, 401));
    await expect(new WebClient("bad", { fetch }).auth.test()).rejects.toMatchObject({ error: "invalid_auth" });
  });

  it("waits Retry-After on 429 and tries again", async () => {
    vi.useFakeTimers();
    try {
      const onRateLimited = vi.fn();
      const { fetch, calls } = fakeFetch(json({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "2" }), json({ ok: true, channels: [], response_metadata: { next_cursor: "" } }));
      const p = new WebClient("t", { fetch, onRateLimited }).conversations.list();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toMatchObject({ ok: true });
      expect(calls).toHaveLength(2);
      expect(onRateLimited).toHaveBeenCalledWith(expect.objectContaining({ retryAfter: 2 }));
    } finally { vi.useRealTimers(); }
  });

  it("throws RateLimitedError at once with rejectRateLimitedCalls", async () => {
    const { fetch } = fakeFetch(json({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "30" }));
    const err = await new WebClient("t", { fetch, rejectRateLimitedCalls: true }).conversations.list().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfter).toBe(30);
    expect(err.method).toBe("conversations.list");
  });

  it("retries 5xx and network errors with backoff, then gives up", async () => {
    const { fetch, calls } = fakeFetch(new Response("down", { status: 503 }), new TypeError("fetch failed"), json({ ok: true }));
    await expect(new WebClient("t", { fetch, ...fast }).auth.test()).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    // The body is sent again on each try.
    expect(calls.map((c) => c.body)).toEqual(["{}", "{}", "{}"]);

    const down = fakeFetch(...Array.from({ length: 4 }, () => () => new Response("down", { status: 502 })));
    const err = await new WebClient("t", { fetch: down.fetch, ...fast }).auth.test().catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(502);
    expect(down.calls).toHaveLength(4);

    const offline = fakeFetch(new TypeError("fetch failed"));
    await expect(new WebClient("t", { fetch: offline.fetch, retryConfig: { retries: 0 } }).auth.test()).rejects.toBeInstanceOf(RequestError);
  });

  it("paginates by next_cursor", async () => {
    const { fetch, calls } = fakeFetch(
      json({ ok: true, messages: [{ ts: "3" }, { ts: "2" }], has_more: true, response_metadata: { next_cursor: "c2" } }),
      json({ ok: true, messages: [{ ts: "1" }], has_more: false, response_metadata: { next_cursor: "" } }),
    );
    const seen: string[] = [];
    for await (const page of new WebClient("t", { fetch }).paginate("conversations.history", { channel: "C", limit: 2 })) seen.push(...page.messages.map((m) => String(m.ts)));
    expect(seen).toEqual(["3", "2", "1"]);
    expect(JSON.parse(calls[1]!.body)).toEqual({ channel: "C", limit: 2, cursor: "c2" });
  });

  it("reaches a method by name with apiCall", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true, user: { id: "U1" } }));
    await new WebClient("t", { fetch }).apiCall("users.info", { user: "U1" });
    expect(calls[0]!.url).toMatch(/\/api\/users\.info$/);
  });
});

describe("OAuth", () => {
  it("builds the authorize URL", () => {
    const url = new URL(authorizeUrl({ clientId: "A1", scopes: ["chat:write", "channels:read"], redirectUri: "https://x.test/cb", state: "s" }));
    expect(url.origin + url.pathname).toBe("https://app.bundle.direct/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "A1", scope: "chat:write,channels:read", redirect_uri: "https://x.test/cb", state: "s" });
  });

  it("exchanges a code with a form and no token", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true, access_token: "bxb-new", token_type: "bot", team: { id: "W1" } }));
    const install = await exchangeCode({ clientId: "A1", clientSecret: "sec", code: "c0de", redirectUri: "https://x.test/cb", fetch });
    expect(install.access_token).toBe("bxb-new");
    expect(calls[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(calls[0]!.headers.get("authorization")).toBeNull();
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ client_id: "A1", client_secret: "sec", code: "c0de", redirect_uri: "https://x.test/cb" });
  });
});

describe("user tokens (PKCE, rotation)", () => {
  it("makes the S256 challenge (BASE64URL of SHA-256, as openssl dgst -sha256) and a fresh verifier", async () => {
    expect(await codeChallenge("dBjftJeZ4CVP-mJ92ZbmBwZ0xq3qCIhzECc6OkJTlyM")).toBe("gpWCaDjIANI1pSTwyCzkU8PfXbJr3Ull9EqGcB1b1Ak");
    const { verifier, challenge } = await pkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(await codeChallenge(verifier));
  });

  it("asks for user scopes with a code challenge, and exchanges the code with the verifier and no secret", async () => {
    const url = new URL(authorizeUrl({ clientId: "A1", userScopes: ["search:read"], redirectUri: "http://127.0.0.1:8765/cb", state: "s", codeChallenge: "ch" }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "A1", user_scope: "search:read", redirect_uri: "http://127.0.0.1:8765/cb", state: "s", code_challenge: "ch", code_challenge_method: "S256" });
    expect(() => authorizeUrl({ clientId: "A1", redirectUri: "x", state: "s" })).toThrow(TypeError);
    const { fetch, calls } = fakeFetch(json({ ok: true, authed_user: { id: "U1", access_token: "bxp-1", token_type: "user", refresh_token: "bxr-1", expires_in: 43200 } }));
    const res = await exchangeCode({ clientId: "A1", code: "c", codeVerifier: "v", fetch });
    expect(res.authed_user?.access_token).toBe("bxp-1");
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ client_id: "A1", code: "c", code_verifier: "v" });
  });

  it("renews a rotating user token", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true, authed_user: { access_token: "bxp-2", refresh_token: "bxr-2", expires_in: 43200 } }));
    const res = await refreshToken({ clientId: "A1", refreshToken: "bxr-1", fetch });
    expect(res.authed_user?.refresh_token).toBe("bxr-2");
    expect(calls[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ client_id: "A1", grant_type: "refresh_token", refresh_token: "bxr-1" });
  });
});

describe("filesUploadV2", () => {
  it("gets an upload URL per file, posts the bytes without the token, then shares them in one call", async () => {
    const { fetch, calls } = fakeFetch(
      json({ ok: true, upload_url: "https://up.test/u/1", file_id: "F1" }),
      new Response("OK"),
      json({ ok: true, files: [{ id: "F1", name: "a.txt", title: "A", mimetype: "text/plain", size: 2 }] }),
    );
    const client = new WebClient("bxb-test", { fetch, baseUrl: "https://api.test" });
    const res = await client.filesUploadV2({ channel_id: "C1", content: "hi", filename: "a.txt", title: "A", initial_comment: "here", thread_ts: "1.2" });
    expect(res.files[0]!.id).toBe("F1");
    expect(calls.map((c) => c.url)).toEqual(["https://api.test/api/files.getUploadURLExternal", "https://up.test/u/1", "https://api.test/api/files.completeUploadExternal"]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ filename: "a.txt", length: 2 });
    expect(calls[1]!.body).toBe("hi");
    expect(calls[1]!.headers.get("authorization")).toBeNull();
    expect(JSON.parse(calls[2]!.body)).toEqual({ files: [{ id: "F1", title: "A" }], channel_id: "C1", initial_comment: "here", thread_ts: "1.2" });
  });

  it("fails on an upload URL error before sharing anything", async () => {
    const { fetch, calls } = fakeFetch(json({ ok: true, upload_url: "https://up.test/u/1", file_id: "F1" }), new Response("gone", { status: 410 }));
    const client = new WebClient("bxb-test", { fetch, retryConfig: { retries: 0 } });
    await expect(client.filesUploadV2({ channel_id: "C1", file: new Uint8Array([1, 2]), filename: "b.bin" })).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(2);
  });
});

describe("request verification", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "token=x&command=%2Fweather&text=94070";

  it("accepts what signRequest signs, and the API's own format", async () => {
    const now = 1_767_268_800_000;
    const headers = await signRequest(secret, body, now);
    await expect(verifyRequest({ signingSecret: secret, body, headers, now })).resolves.toBeUndefined();
    // Same bytes as apps/api/src/lib/signing.ts: v0=<hex HMAC-SHA256(secret, "v0:" + ts + ":" + body)>
    const { createHmac } = await import("node:crypto");
    expect(headers["X-Bundle-Signature"]).toBe(`v0=${createHmac("sha256", secret).update(`v0:1767268800:${body}`).digest("hex")}`);
    expect(await isValidRequest({ signingSecret: secret, body: new TextEncoder().encode(body), headers: new Headers(headers), now })).toBe(true);
  });

  it("accepts Slack's documented example (same scheme, Bundle's header names)", async () => {
    const headers = { "X-Bundle-Request-Timestamp": "1531420618", "X-Bundle-Signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503" };
    const slackBody = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    expect(await isValidRequest({ signingSecret: secret, body: slackBody, headers, now: 1531420618_000 })).toBe(true);
  });

  it("rejects a wrong secret, a changed body and an old timestamp", async () => {
    const now = 1_767_268_800_000;
    const headers = await signRequest(secret, body, now);
    expect(await isValidRequest({ signingSecret: "nope", body, headers, now })).toBe(false);
    expect(await isValidRequest({ signingSecret: secret, body: `${body}&x=1`, headers, now })).toBe(false);
    expect(await isValidRequest({ signingSecret: secret, body, headers, now: now + 301_000 })).toBe(false);
    expect(await isValidRequest({ signingSecret: secret, body, headers: {}, now })).toBe(false);
  });
});

describe("webhooks", () => {
  it("posts JSON to the webhook URL and throws on an unknown webhook", async () => {
    const { fetch, calls } = fakeFetch(new Response("ok"), new Response("gone", { status: 404 }));
    const hook = new IncomingWebhook("https://app.test/v1/hooks/W/H/S", { username: "CI" }, { fetch });
    await hook.send("Deployed");
    expect(JSON.parse(calls[0]!.body)).toEqual({ username: "CI", text: "Deployed" });
    await expect(hook.send({ text: "x" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("AgentClient", () => {
  it("talks to the agent routes with the bat_ token and an idempotency key", async () => {
    const { fetch, calls } = fakeFetch(
      json({ workspaces: [{ id: "W1", name: "Acme" }] }),
      json({ message: { id: "M1", channelId: "C1", seq: 4, text: "hi", createdAt: 1 } }),
      json({ messages: [], hasMore: false }),
    );
    const agent = new AgentClient("bat_x", { fetch, baseUrl: "https://api.test" });
    const ws = await agent.workspaceId();
    expect(ws).toBe("W1");
    await agent.postMessage(ws, "C1", { text: "hi" }, { idempotencyKey: "k1" });
    await agent.listMessages(ws, "C1", { limit: 5, before: 10 });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "GET /v1/workspaces", "POST /v1/w/W1/channels/C1/messages", "GET /v1/w/W1/channels/C1/messages?limit=5&before=10",
    ]);
    expect(calls.every((c) => c.headers.get("authorization") === "Bearer bat_x")).toBe(true);
    expect(calls[1]!.headers.get("idempotency-key")).toBe("k1");
  });

  it("asks a token function before each request, and adds and removes reactions (204)", async () => {
    const { fetch, calls } = fakeFetch(new Response(null, { status: 204 }), new Response(null, { status: 204 }));
    let current = "t1";
    const agent = new AgentClient(async () => current, { fetch, baseUrl: "https://api.test" });
    await agent.addReaction("W1", "M1", "wave");
    current = "t2";
    await agent.removeReaction("W1", "M1", "wave");
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname} ${c.headers.get("authorization")} ${c.body}`)).toEqual([
      'POST /v1/w/W1/messages/M1/reactions Bearer t1 {"emoji":"wave"}',
      'DELETE /v1/w/W1/messages/M1/reactions Bearer t2 {"emoji":"wave"}',
    ]);
  });

  it("listens: hello with lastSeq, skips its own messages, reconnects", async () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      sent: string[] = [];
      constructor(readonly url: string) { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
      send(d: string) { this.sent.push(d); }
      close() { this.dispatchEvent(new Event("close")); }
      /** Delivers a frame and waits for the listener's work. */
      async receive(data: string) { this.dispatchEvent(new MessageEvent("message", { data })); await new Promise((r) => setTimeout(r, 0)); }
    }
    const answers = () => [json({ me: { userId: "U_AGENT" } }), json({ ticket: "t", url: "wss://rt.test/1", expiresAt: 1 }), json({ ticket: "t2", url: "wss://rt.test/2", expiresAt: 1 })];
    const { fetch } = fakeFetch(...answers());
    const got: string[] = [];
    const agent = new AgentClient("bat_x", { fetch });
    const l = agent.listen("W1", { WebSocket: FakeSocket as unknown as typeof WebSocket, reconnectDelay: 1, onMessage: (m) => { got.push(m.text); } });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(1));
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({ op: "hello", platform: "web" });
    const frame = (seq: number, authorId: string, text: string) => JSON.stringify({ op: "event", envelope: { seq, event: { type: "message.created", message: { id: `M${seq}`, channelId: "C", seq, authorId, text, createdAt: 1 } } } });
    await sockets[0]!.receive(frame(7, "U_ME", "mine"));
    await sockets[0]!.receive(frame(8, "U_AGENT", "own"));
    expect(got).toEqual(["mine"]);
    expect(l.lastSeq).toBe(8);
    sockets[0]!.close();
    await vi.waitFor(() => expect(sockets[1]?.sent).toHaveLength(1));
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ op: "hello", lastSeq: 8 });
    l.close();
  });
});

describe("package", () => {
  it("SDK_VERSION matches package.json", () => {
    expect(SDK_VERSION).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  });
  it("retryAfterSeconds reads seconds and dates", () => {
    expect(retryAfterSeconds(new Headers({ "retry-after": "5" }))).toBe(5);
    expect(retryAfterSeconds(new Headers({ "retry-after": new Date(10_000).toUTCString() }), 0)).toBe(10);
    expect(retryAfterSeconds(new Headers())).toBe(1);
  });
});
