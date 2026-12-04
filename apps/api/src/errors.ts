/**
 * Stable, machine-readable API error codes (docs/api.md #119) and their HTTP mapping.
 * Clients branch on `code`, never on `message`.
 */
export const API_ERROR_CODES = [
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "FORBIDDEN",
  "NOT_FOUND",
  "GONE",
  "VALIDATION_ERROR",
  "CONFLICT",
  "RESOURCE_VERSION_CONFLICT",
  "IDEMPOTENCY_REPLAY",
  "RATE_LIMITED",
  "INTEGRATION_AUTH_EXPIRED",
  "INTEGRATION_RATE_LIMITED",
  "EXTERNAL_RESOURCE_NOT_FOUND",
  "EXTERNAL_CONFLICT",
  "WEBHOOK_INVALID",
  "SYNC_REQUIRED",
  "PROTOCOL_UNSUPPORTED",
  "SERVER_UNAVAILABLE",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const HTTP_STATUS_FOR_CODE: Record<ApiErrorCode, number> = {
  AUTH_REQUIRED: 401,
  AUTH_EXPIRED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  GONE: 410,
  VALIDATION_ERROR: 400,
  CONFLICT: 409,
  RESOURCE_VERSION_CONFLICT: 409,
  IDEMPOTENCY_REPLAY: 409,
  RATE_LIMITED: 429,
  INTEGRATION_AUTH_EXPIRED: 424,
  INTEGRATION_RATE_LIMITED: 429,
  EXTERNAL_RESOURCE_NOT_FOUND: 424,
  EXTERNAL_CONFLICT: 409,
  WEBHOOK_INVALID: 400,
  SYNC_REQUIRED: 409,
  PROTOCOL_UNSUPPORTED: 426,
  SERVER_UNAVAILABLE: 503,
};

const DEFAULT_MESSAGES: Record<ApiErrorCode, string> = {
  AUTH_REQUIRED: "Sign in to continue.",
  AUTH_EXPIRED: "Your session has expired. Sign in again.",
  FORBIDDEN: "You do not have permission to do that.",
  NOT_FOUND: "The resource was not found.",
  GONE: "The resource is no longer available.",
  VALIDATION_ERROR: "The request is invalid.",
  CONFLICT: "The request conflicts with the current state.",
  RESOURCE_VERSION_CONFLICT: "The resource changed before this operation completed.",
  IDEMPOTENCY_REPLAY: "This idempotency key was already used with a different request.",
  RATE_LIMITED: "Too many requests. Try again shortly.",
  INTEGRATION_AUTH_EXPIRED: "The integration needs to be reconnected.",
  INTEGRATION_RATE_LIMITED: "The integration is rate limited. Try again shortly.",
  EXTERNAL_RESOURCE_NOT_FOUND: "The external resource was not found.",
  EXTERNAL_CONFLICT: "The external system reported a conflict.",
  WEBHOOK_INVALID: "The webhook could not be verified.",
  SYNC_REQUIRED: "Local state is out of date. Resynchronise and retry.",
  PROTOCOL_UNSUPPORTED: "This client version is not supported. Update CONFLUX.",
  SERVER_UNAVAILABLE: "The server could not complete the request. Try again.",
};

export class ApiError extends Error {
  public readonly statusCode: number;

  public constructor(
    public readonly code: ApiErrorCode,
    message?: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message ?? DEFAULT_MESSAGES[code]);
    this.name = "ApiError";
    this.statusCode = HTTP_STATUS_FOR_CODE[code];
  }
}
