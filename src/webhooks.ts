/**
 * Incoming webhooks and response_url, as @slack/webhook's IncomingWebhook. The URL is the credential.
 *
 *   await new IncomingWebhook(process.env.BUNDLE_WEBHOOK_URL).send({ text: "Deployed" });
 *   await respond(payload.response_url, { text: "Done", replace_original: true });
 */
import { HttpError } from "./errors.ts";
import type { IncomingWebhookRequest, ResponseUrlRequest } from "./generated/types.gen.ts";
import { retryingFetch, type FetchPolicy } from "./retry.ts";
import { SDK_VERSION } from "./constants.ts";

async function post(url: string, body: unknown, policy: FetchPolicy): Promise<void> {
  const res = await retryingFetch(policy)(url, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": `bundle-sdk-js/${SDK_VERSION}` }, body: JSON.stringify(body) });
  if (!res.ok) throw new HttpError(res.status, res.statusText, await res.text().catch(() => undefined), res.headers);
  await res.body?.cancel();
}

export class IncomingWebhook {
  constructor(readonly url: string, readonly defaults: Partial<IncomingWebhookRequest> = {}, readonly options: FetchPolicy = {}) {}

  /** Posts to the webhook's channel. A string is sent as `text`. */
  send(message: string | IncomingWebhookRequest): Promise<void> {
    return post(this.url, { ...this.defaults, ...(typeof message === "string" ? { text: message } : message) }, this.options);
  }
}

/** Answers a slash command or interaction through its `response_url` (30 minutes, 5 uses). */
export function respond(responseUrl: string, message: string | ResponseUrlRequest, options: FetchPolicy = {}): Promise<void> {
  return post(responseUrl, typeof message === "string" ? { text: message } : message, options);
}
