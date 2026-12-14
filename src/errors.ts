/**
 * Errors thrown by the SDK, one class per cause (as @slack/web-api's ErrorCode): check with `instanceof` or `error.code`.
 */
import type { ErrorResponse } from "./generated/types.gen.ts";

export const ErrorCode = {
  /** The API answered `ok: false` (an invalid argument, a missing scope, an unknown channel…). */
  PlatformError: "bundle_sdk_platform_error",
  /** Rate limited and the client was told not to wait (`rejectRateLimitedCalls`), or ran out of retries. */
  RateLimitedError: "bundle_sdk_rate_limited_error",
  /** An HTTP status the SDK can't read as a Web API answer (a 5xx after its retries, a 404 on a webhook…). */
  HttpError: "bundle_sdk_http_error",
  /** The request never got an answer (DNS, TLS, connection reset, timeout). */
  RequestError: "bundle_sdk_request_error",
  /** A request from Bundle failed signature verification. */
  SignatureError: "bundle_sdk_signature_error",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class BundleError extends Error {
  constructor(readonly code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** `ok: false` from the Web API. `error` is the API's code, such as `channel_not_found` or `missing_scope`. */
export class BundleApiError extends BundleError {
  readonly error: string;
  readonly data: ErrorResponse;
  constructor(readonly method: string, data: ErrorResponse) {
    super(ErrorCode.PlatformError, `${method} failed: ${data.error}${data.needed ? ` (needs ${data.needed})` : ""}${data.detail ? `: ${data.detail}` : ""}`);
    this.error = data.error;
    this.data = data;
  }
  /** With `missing_scope`: the scope the method needs. */
  get needed(): string | undefined { return this.data.needed; }
  get provided(): string | undefined { return this.data.provided; }
}

export class RateLimitedError extends BundleError {
  /** Seconds the API asked to wait (`Retry-After`). */
  constructor(readonly retryAfter: number, readonly method?: string) {
    super(ErrorCode.RateLimitedError, `${method ?? "request"} was rate limited; retry after ${retryAfter}s`);
  }
}

export class HttpError extends BundleError {
  constructor(readonly status: number, readonly statusText: string, readonly body: unknown, readonly headers: Headers) {
    super(ErrorCode.HttpError, `HTTP ${status} ${statusText}`.trim());
  }
}

export class RequestError extends BundleError {
  constructor(cause: unknown) {
    super(ErrorCode.RequestError, `request failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export class SignatureError extends BundleError {
  constructor(message: string) {
    super(ErrorCode.SignatureError, message);
  }
}
