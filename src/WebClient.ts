/**
 * The Web API client, shaped like @slack/web-api's WebClient:
 *
 *   const bundle = new WebClient(process.env.BUNDLE_BOT_TOKEN);
 *   await bundle.chat.postMessage({ channel, text: "Hello" });
 *   for await (const page of bundle.paginate("conversations.history", { channel })) …
 *
 * Calls go through the client Hey API generated from the spec (src/generated), with Bundle's retry policy as its fetch.
 * `ok: false` throws BundleApiError; 429 waits `Retry-After` (or throws RateLimitedError with rejectRateLimitedCalls).
 */
import { createClient, createConfig, urlSearchParamsBodySerializer, type Client } from "./generated/client/index.ts";
import { BundleApiError, BundleError, HttpError, RequestError } from "./errors.ts";
import type { ErrorResponse } from "./generated/types.gen.ts";
import { FORM_METHODS, WEB_API_METHOD_NAMES, type CallOptions, type PaginatedMethodName, type WebApiMethodName, type WebApiMethodTable, type WebApiMethods } from "./methods.gen.ts";
import { retryingFetch, type FetchPolicy } from "./retry.ts";
import { DEFAULT_BASE_URL, SDK_VERSION } from "./constants.ts";
import { filesUploadV2, type FilesUploadV2Arguments } from "./uploads.ts";
import type { FilesCompleteUploadExternalResponse } from "./generated/types.gen.ts";

export { DEFAULT_BASE_URL, SDK_VERSION };

export interface WebClientOptions extends FetchPolicy {
  /** API origin. Default https://app.bundle.direct. */
  baseUrl?: string;
  /** Extra headers on every call. */
  headers?: Record<string, string>;
}

type Args<M extends WebApiMethodName> = WebApiMethodTable[M]["args"] & CallOptions;
type Result<M extends WebApiMethodName> = WebApiMethodTable[M]["result"];

class WebClientBase {
  readonly token: string | undefined;
  /** The generated Hey API client underneath, for interceptors (`client.interceptors.request.use(…)`). */
  readonly client: Client;
  /** The retrying fetch, without the token: for files upload v2's upload URLs. */
  readonly uploadFetch: typeof fetch;

  constructor(token?: string, options: WebClientOptions = {}) {
    this.token = token;
    this.uploadFetch = retryingFetch(options);
    this.client = createClient(
      createConfig({
        baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
        fetch: this.uploadFetch,
        headers: { "User-Agent": `bundle-sdk-js/${SDK_VERSION}`, ...options.headers },
      }),
    );
    // client.chat.postMessage(…) etc.: one function per method in the spec, grouped by its dotted name.
    for (const name of WEB_API_METHOD_NAMES) {
      const parts = name.split(".");
      let node = this as unknown as Record<string, any>;
      for (const p of parts.slice(0, -1)) node = node[p] ??= {};
      node[parts.at(-1)!] = (args?: Record<string, unknown>) => this.apiCall(name, args as Args<typeof name>);
    }
  }

  /**
   * Call any method by name. Typed for the methods in this SDK's spec; `apiCall<any>("new.method", …)` reaches one
   * the SDK doesn't know yet.
   */
  async apiCall<M extends WebApiMethodName>(method: M, args?: Args<M>): Promise<Result<M>>;
  async apiCall(method: string, args?: Record<string, unknown>): Promise<Record<string, unknown> & { ok: true }>;
  async apiCall(method: string, args: Record<string, unknown> = {}): Promise<any> {
    const { token, ...body } = args as Record<string, unknown> & CallOptions;
    const form = FORM_METHODS.has(method);
    const auth = token ?? this.token;
    const { data, error, response } = await this.client.post({
      url: `/api/${method}`,
      body,
      ...(form ? { ...urlSearchParamsBodySerializer, headers: { "Content-Type": "application/x-www-form-urlencoded" } } : { headers: { "Content-Type": "application/json" } }),
      ...(auth ? { auth, security: [{ scheme: "bearer", type: "http" }] } : {}),
      parseAs: "json",
      throwOnError: false,
    });
    if (!response) throw error instanceof BundleError ? error : new RequestError(error);
    const answer = (data ?? error) as (Record<string, unknown> & { ok?: boolean }) | undefined;
    if (answer && answer.ok === false) throw new BundleApiError(method, answer as unknown as ErrorResponse);
    if (!response.ok || !answer || answer.ok !== true) throw new HttpError(response.status, response.statusText, answer, response.headers);
    return answer;
  }

  /**
   * Upload files and share them in a channel (files upload v2, as Slack's filesUploadV2): one file
   * (`file`/`content` + `filename`) or up to 10 (`file_uploads`).
   */
  filesUploadV2(args: FilesUploadV2Arguments): Promise<FilesCompleteUploadExternalResponse> {
    return filesUploadV2(this as never, args);
  }

  /**
   * Every page of a cursor-paged method (`conversations.list`, `conversations.history`), following
   * `response_metadata.next_cursor` until it's empty. Stops early when `shouldStop(page)` is true.
   */
  async *paginate<M extends PaginatedMethodName>(method: M, args: Args<M>, shouldStop?: (page: Result<M>) => boolean): AsyncGenerator<Result<M>, void, undefined> {
    let cursor = (args as { cursor?: string }).cursor;
    for (;;) {
      const page = await this.apiCall(method, { ...args, ...(cursor ? { cursor } : {}) } as Args<M>);
      yield page;
      cursor = (page as { response_metadata?: { next_cursor?: string } }).response_metadata?.next_cursor;
      if (!cursor || shouldStop?.(page)) return;
    }
  }
}

/** A Web API client: the methods of `WebApiMethods` (`client.chat.postMessage(…)`) plus apiCall and paginate. */
export type WebClient = WebClientBase & WebApiMethods;
export const WebClient = WebClientBase as unknown as new (token?: string, options?: WebClientOptions) => WebClient;
