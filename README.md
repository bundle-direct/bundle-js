<img src="https://github.com/bundle-direct.png" alt="Bundle" width="64" height="64">

# @bundle-direct/sdk

The official Bundle SDK for JavaScript and TypeScript (Node 20+, Cloudflare Workers, Deno, Bun, browsers).
Guides: https://bundle.direct/developers/sdks

```ts
import { WebClient } from "@bundle-direct/sdk";

const bundle = new WebClient(process.env.BUNDLE_BOT_TOKEN);
await bundle.chat.postMessage({ channel: "C123", text: "Hello from my app" });

for await (const page of bundle.paginate("conversations.history", { channel: "C123" })) {
  for (const m of page.messages) console.log(m.text);
}
```

- `WebClient`: every Web API method as `client.group.method(args)`, typed; `apiCall(name, args)`; `paginate()`.
- Retries: 429 waits `Retry-After`, 5xx and network errors back off (`retryConfig`, `rejectRateLimitedCalls`).
- Errors: `BundleApiError` (`ok: false`, with `error`, `needed`), `RateLimitedError`, `HttpError`, `RequestError`.
- `verifyRequest()` / `isValidRequest()`: check `X-Bundle-Signature` on commands, interactivity and events.
- OAuth: `authorizeUrl()`, `newState()`, `exchangeCode()`.
- `IncomingWebhook`, `respond(response_url, …)`.
- `AgentClient`: an external agent's `bat_` token (or a function that gives the current token): workspace, bootstrap, messages, reactions, `listen()` on the realtime socket.
- `operations` + `createClient`: the generated layer, for callers that bring their own transport per call (Bundle's own apps).

## Development

The code under `src/generated` is made by [Hey API](https://heyapi.dev) from `../spec/openapi.json`, which
`../spec/build.ts` makes from the public spec on bundle.direct/developers. After an API change:

```bash
pnpm --filter @bundle-direct/sdk generate
```

`test/generated.test.ts` fails when the committed code is out of date. `apps/api/test/sdk.test.ts` runs the SDK against the API.

---

This repository is a release mirror of the SDK in Bundle's monorepo, where changes are made. Issues are welcome here. License: MIT.
