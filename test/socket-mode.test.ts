import { describe, expect, it, vi } from "vitest";
import { SocketModeClient } from "../src/index.ts";

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  sent: string[] = [];
  constructor(readonly url: string) { super(); FakeSocket.all.push(this); queueMicrotask(() => this.frame({ type: "hello", num_connections: 1 })); }
  send(d: string) { this.sent.push(d); }
  close() { this.dispatchEvent(new Event("close")); }
  frame(f: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(f) })); }
}

describe("SocketModeClient", () => {
  it("opens with the app token, dispatches envelopes by type and event type, acks, reconnects on disconnect", async () => {
    FakeSocket.all = [];
    const calls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      calls.push(`${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
      return Response.json({ ok: true, url: `wss://sm.test/${calls.length}` });
    }) as unknown as typeof globalThis.fetch;
    const socket = new SocketModeClient({ appToken: "bxa-1", fetch, WebSocket: FakeSocket as unknown as typeof WebSocket, reconnectDelay: 1 });
    const seen: string[] = [];
    socket.on("events_api", async ({ ack }) => { seen.push("events_api"); await ack(); });
    socket.on("app_mention", ({ payload }) => { seen.push(`app_mention:${payload.event.text}`); });
    socket.on("slash_commands", async ({ payload, ack }) => { await ack({ text: `You said ${payload.text}` }); });
    await socket.start();
    expect(calls).toEqual(["/api/apps.connections.open Bearer bxa-1"]);

    const s = FakeSocket.all[0]!;
    s.frame({ envelope_id: "e1", type: "events_api", accepts_response_payload: false, payload: { event: { type: "app_mention", text: "hi" } } });
    s.frame({ envelope_id: "e2", type: "slash_commands", accepts_response_payload: true, payload: { text: "deploy" } });
    await vi.waitFor(() => expect(s.sent).toHaveLength(2));
    await vi.waitFor(() => expect(seen).toEqual(["events_api", "app_mention:hi"]));
    expect(s.sent.map((x) => JSON.parse(x))).toEqual([{ envelope_id: "e1" }, { envelope_id: "e2", payload: { text: "You said deploy" } }]);

    s.frame({ type: "disconnect", reason: "refresh_requested" });
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2));
    expect(FakeSocket.all[1]!.url).toBe("wss://sm.test/2");
    socket.stop();
  });
});
