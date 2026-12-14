/**
 * An external agent (a `bat_…` token): the REST routes it talks with, plus the realtime socket it listens on.
 *
 *   const agent = new AgentClient(process.env.BUNDLE_AGENT_TOKEN);
 *   const ws = await agent.workspaceId();
 *   agent.listen(ws, { onMessage: async (m) => agent.postMessage(ws, m.channelId, { text: "Hi", threadRootId: m.threadRootId ?? m.id }) });
 *
 * Built on the operations Hey API generated from the spec (src/generated/sdk.gen.ts).
 */
import { DEFAULT_BASE_URL, SDK_VERSION } from "./constants.ts";
import { BundleError, HttpError, RequestError } from "./errors.ts";
import { createClient, createConfig, type Client } from "./generated/client/index.ts";
import * as ops from "./generated/sdk.gen.ts";
import type { AgentBootstrapResponse, AgentListChannelsResponse, AgentListMessagesData, AgentListMessagesResponse, AgentPostMessageRequest, AgentPostMessageResponse, AgentRealtimeTicketResponse, AgentWorkspacesResponse } from "./generated/types.gen.ts";
import { retryingFetch, type FetchPolicy } from "./retry.ts";

export interface AgentClientOptions extends FetchPolicy {
  baseUrl?: string;
  headers?: Record<string, string>;
}

export type AgentMessage = AgentListMessagesResponse["messages"][number];

/** The agent's token, or a function that gives the current one (called before each request: a token that refreshes). */
export type AgentToken = string | (() => string | undefined | Promise<string | undefined>);

/** A realtime event, as `{ op: "event", envelope: { seq, event } }` frames carry them. */
export interface RealtimeEvent { type: string; [key: string]: unknown }

export interface ListenOptions {
  /** Every event, as it arrives. */
  onEvent?: (event: RealtimeEvent, seq: number) => void | Promise<void>;
  /** `message.created` from anyone but the agent itself. */
  onMessage?: (message: AgentMessage, event: RealtimeEvent) => void | Promise<void>;
  onError?: (error: unknown) => void;
  /** Sent in `hello`, so Bundle can tell clients apart. Default `bundle-sdk-js/<version>`. */
  clientVersion?: string;
  /** Delay before reconnecting, ms. Default 2 000. */
  reconnectDelay?: number;
  /** The WebSocket constructor (Node 22+, Workers, Deno and browsers have a global one). */
  WebSocket?: typeof WebSocket;
}

export interface Listener {
  /** Stops listening and closes the socket. */
  close(): void;
  /** The last event `seq` seen (passed in `hello` on reconnect to get what was missed). */
  readonly lastSeq: number | undefined;
}

const unwrap = async <T>(p: Promise<{ data?: T; error?: unknown; response?: Response }>): Promise<T> => {
  const { data, error, response } = await p;
  if (!response) throw error instanceof BundleError ? error : new RequestError(error);
  if (!response.ok || data === undefined) throw new HttpError(response.status, response.statusText, error, response.headers);
  return data;
};

export class AgentClient {
  readonly client: Client;

  constructor(readonly token: AgentToken, options: AgentClientOptions = {}) {
    this.client = createClient(createConfig({
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      fetch: retryingFetch(options),
      auth: typeof token === "function" ? () => token() : token,
      headers: { "User-Agent": `bundle-sdk-js/${SDK_VERSION}`, ...options.headers },
    }));
  }

  /** The workspaces the agent belongs to (one). */
  workspaces(): Promise<AgentWorkspacesResponse> {
    return unwrap(ops.agentWorkspaces({ client: this.client }));
  }

  /** The agent's workspace id. */
  async workspaceId(): Promise<string> {
    const { workspaces } = await this.workspaces();
    const id = workspaces[0]?.id;
    if (!id) throw new Error("the agent belongs to no workspace");
    return id;
  }

  /** `me`, members, the channels it can see… */
  bootstrap(ws: string): Promise<AgentBootstrapResponse> {
    return unwrap(ops.agentBootstrap({ client: this.client, path: { ws } }));
  }

  listChannels(ws: string): Promise<AgentListChannelsResponse> {
    return unwrap(ops.agentListChannels({ client: this.client, path: { ws } }));
  }

  listMessages(ws: string, channelId: string, query?: AgentListMessagesData["query"]): Promise<AgentListMessagesResponse> {
    return unwrap(ops.agentListMessages({ client: this.client, path: { ws, channelId }, ...(query ? { query } : {}) }));
  }

  /** Posts as the agent. Pass `idempotencyKey` so a retry within 24 h doesn't post twice (default: a new UUID per call). */
  postMessage(ws: string, channelId: string, body: AgentPostMessageRequest, opts: { idempotencyKey?: string } = {}): Promise<AgentPostMessageResponse> {
    return unwrap(ops.agentPostMessage({ client: this.client, path: { ws, channelId }, body, headers: { "Idempotency-Key": opts.idempotencyKey ?? crypto.randomUUID() } }));
  }

  async addReaction(ws: string, messageId: string, emoji: string): Promise<void> {
    await unwrap(ops.agentAddReaction({ client: this.client, path: { ws, messageId }, body: { emoji } }));
  }

  async removeReaction(ws: string, messageId: string, emoji: string): Promise<void> {
    await unwrap(ops.agentRemoveReaction({ client: this.client, path: { ws, messageId }, body: { emoji } }));
  }

  /** A one-time ticket for the realtime socket (valid a minute). */
  realtimeTicket(ws: string): Promise<AgentRealtimeTicketResponse> {
    return unwrap(ops.agentRealtimeTicket({ client: this.client, path: { ws } }));
  }

  /**
   * Listens on the realtime socket: ticket → WebSocket → `hello`, a `ping` every 30 s, and a reconnect (passing the last
   * `seq`) when it drops. While it's open the agent shows as listening and people can DM it.
   */
  listen(ws: string, opts: ListenOptions = {}): Listener {
    const WS = opts.WebSocket ?? globalThis.WebSocket;
    if (!WS) throw new Error("no WebSocket: pass ListenOptions.WebSocket (Node 21 and older: the `ws` package)");
    let lastSeq: number | undefined;
    let socket: WebSocket | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let me: string | undefined;

    const connect = async () => {
      try {
        me ??= ((await this.bootstrap(ws)) as { me?: { userId?: string } }).me?.userId;
        const { url } = await this.realtimeTicket(ws);
        if (closed) return;
        const s = new WS(url);
        socket = s;
        s.addEventListener("open", () => {
          s.send(JSON.stringify({ op: "hello", lastSeq, platform: "web", clientVersion: opts.clientVersion ?? `bundle-sdk-js/${SDK_VERSION}` }));
          ping = setInterval(() => s.send("ping"), 30_000);
        });
        s.addEventListener("message", async (e: { data: unknown }) => {
          const data = e.data;
          if (data === "pong" || typeof data !== "string") return;
          try {
            const frame = JSON.parse(data) as { op?: string; envelope?: { seq: number; event: RealtimeEvent } };
            if (frame.op !== "event" || !frame.envelope) return;
            lastSeq = frame.envelope.seq;
            const event = frame.envelope.event;
            await opts.onEvent?.(event, lastSeq);
            const message = (event as { message?: AgentMessage }).message;
            if (event.type === "message.created" && message && message.authorId !== me) await opts.onMessage?.(message, event);
          } catch (err) { opts.onError?.(err); }
        });
        s.addEventListener("error", (e: unknown) => opts.onError?.(e));
        s.addEventListener("close", () => { clearInterval(ping); if (!closed) setTimeout(connect, opts.reconnectDelay ?? 2_000); });
      } catch (err) {
        opts.onError?.(err);
        if (!closed) setTimeout(connect, opts.reconnectDelay ?? 2_000);
      }
    };
    void connect();
    return {
      close() { closed = true; clearInterval(ping); socket?.close(); },
      get lastSeq() { return lastSeq; },
    };
  }
}
