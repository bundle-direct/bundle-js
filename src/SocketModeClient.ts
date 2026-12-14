/**
 * Socket Mode, as @slack/socket-mode: an app with an app-level token (`bxa-…`) gets its events, slash commands and
 * interactions over a WebSocket instead of a public HTTPS URL.
 *
 *   const socket = new SocketModeClient({ appToken: process.env.BUNDLE_APP_TOKEN });
 *   socket.on("events_api", async ({ payload, ack }) => { await ack(); console.log(payload.event.type); });
 *   socket.on("slash_commands", async ({ payload, ack }) => ack({ text: `You said ${payload.text}` }));
 *   await socket.start();
 *
 * apps.connections.open → a `wss://` URL; envelopes `{ envelope_id, type, payload, accepts_response_payload,
 * retry_attempt?, retry_reason? }` must be acked with `{ envelope_id, payload? }` within 3 seconds; `hello` opens and
 * `disconnect` asks the client to reconnect (it does, on a fresh URL).
 */
import { SDK_VERSION } from "./constants.ts";
import { WebClient, type WebClientOptions } from "./WebClient.ts";

export type SocketModeEnvelopeType = "events_api" | "interactive" | "slash_commands";

export interface SocketModeEnvelope {
  envelope_id: string;
  type: SocketModeEnvelopeType | (string & {});
  payload: any;
  accepts_response_payload: boolean;
  retry_attempt?: number;
  retry_reason?: string;
}

export interface SocketModeEvent extends SocketModeEnvelope {
  /** Acknowledge within 3 seconds; for slash commands and interactions, optionally with a response payload. */
  ack(response?: Record<string, unknown>): Promise<void>;
}

type Listener = (event: SocketModeEvent) => void | Promise<void>;

export interface SocketModeOptions extends WebClientOptions {
  /** An app-level token (`bxa-…`). */
  appToken: string;
  /** The WebSocket constructor (Node 22+, Workers, Deno and browsers have a global one). */
  WebSocket?: typeof WebSocket;
  /** Delay before reconnecting after a drop, ms. Default 2 000. */
  reconnectDelay?: number;
  /** Called on errors that don't stop the client (a listener that threw, a bad frame, a failed reconnect). */
  onError?: (error: unknown) => void;
}

export class SocketModeClient {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly web: WebClient;
  private socket: WebSocket | undefined;
  private stopped = true;
  /** The `hello` frame of the current connection. */
  hello: Record<string, unknown> | undefined;

  constructor(private readonly options: SocketModeOptions) {
    const { appToken, WebSocket: _ws, reconnectDelay: _r, onError: _e, ...web } = options;
    this.web = new WebClient(appToken, { ...web, headers: { ...web.headers, "User-Agent": `bundle-sdk-js/${SDK_VERSION} socket-mode` } });
  }

  /**
   * Listen to an envelope type (`events_api`, `slash_commands`, `interactive`), an Events API event type
   * (`message`, `app_mention`, …), or `"*"` for every envelope.
   */
  on(type: string, listener: Listener): this {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
    return this;
  }

  off(type: string, listener: Listener): this {
    this.listeners.get(type)?.delete(listener);
    return this;
  }

  /** Connects (apps.connections.open → wss) and resolves on `hello`. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  /** Closes the socket and stops reconnecting. */
  stop(): void {
    this.stopped = true;
    this.socket?.close();
    this.socket = undefined;
  }

  private async connect(): Promise<void> {
    const WS = this.options.WebSocket ?? globalThis.WebSocket;
    if (!WS) throw new Error("no WebSocket: pass SocketModeOptions.WebSocket (Node 21 and older: the `ws` package)");
    const { url } = await this.web.apps.connections.open();
    if (!url) throw new Error("apps.connections.open answered without a url");
    const socket = new WS(url);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      let opened = false;
      socket.addEventListener("message", (e: { data: unknown }) => {
        if (typeof e.data !== "string") return;
        let frame: Record<string, any>;
        try { frame = JSON.parse(e.data); } catch (err) { this.options.onError?.(err); return; }
        if (frame.type === "hello") { this.hello = frame; opened = true; resolve(); return; }
        if (frame.type === "disconnect") { socket.close(); return; }
        if (typeof frame.envelope_id === "string") void this.dispatch(socket, frame as SocketModeEnvelope);
      });
      socket.addEventListener("close", () => {
        if (!opened) reject(new Error("Socket Mode connection closed before hello"));
        if (this.socket === socket && !this.stopped) this.reconnect();
      });
      socket.addEventListener("error", (e: unknown) => { if (!opened) reject(e); else this.options.onError?.(e); });
    });
  }

  private reconnect(): void {
    setTimeout(() => {
      if (this.stopped) return;
      this.connect().catch((err) => { this.options.onError?.(err); this.reconnect(); });
    }, this.options.reconnectDelay ?? 2_000);
  }

  private async dispatch(socket: WebSocket, envelope: SocketModeEnvelope): Promise<void> {
    let acked = false;
    const event: SocketModeEvent = {
      ...envelope,
      ack: async (response) => {
        if (acked) return;
        acked = true;
        socket.send(JSON.stringify({ envelope_id: envelope.envelope_id, ...(response && envelope.accepts_response_payload ? { payload: response } : {}) }));
      },
    };
    const eventType = envelope.type === "events_api" ? envelope.payload?.event?.type : undefined;
    const targets = [...(this.listeners.get(envelope.type) ?? []), ...(eventType ? this.listeners.get(eventType) ?? [] : []), ...(this.listeners.get("*") ?? [])];
    for (const listener of targets) {
      try { await listener(event); } catch (err) { this.options.onError?.(err); }
    }
  }
}
