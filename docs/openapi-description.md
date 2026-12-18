Decentralized parametric insurance protocol on Stellar Soroban

## Rate Limiting

All endpoints are protected by a rate limiter applied per client IP address. Most endpoints use the app-wide default below, but a few sensitive endpoints enforce a tighter, endpoint-specific window — check that endpoint's own 429 response description (below in this doc) for its exact limit and reset window.

| Parameter | Value |
|-----------|-------|
| Window    | 60 seconds (default) |
| Limit     | 60 requests per window (default) |
| Scope     | Per IP address (`X-Forwarded-For` is honoured only from proxies trusted via `TRUST_PROXY`) |

| Endpoint | Window | Limit |
|----------|--------|-------|
| `POST /auth/challenge`, `POST /auth/login` | 60 seconds | 10 requests |
| `POST /claims` | 60 seconds | 5 requests |
| All other endpoints | 60 seconds | 60 requests |

### Response headers

Every response includes the following headers so clients can track their current usage. `X-RateLimit-Limit` and `X-RateLimit-Reset` reflect the window of the specific endpoint called, not always the app-wide default:

| Header | Description |
|--------|-------------|
| `X-RateLimit-Limit` | Maximum requests allowed in the current window for this endpoint |
| `X-RateLimit-Remaining` | Requests remaining before the limit is hit |
| `X-RateLimit-Reset` | Unix timestamp (seconds) at which this endpoint's window resets |

### Exceeded limit — 429 Too Many Requests

When the limit is exceeded the API responds with HTTP **429** and an additional `Retry-After` header indicating how many seconds to wait before retrying.

```json
{
  "success": false,
  "errorCode": "TOO_MANY_REQUESTS",
  "error": "Too many requests. Please try again later.",
  "statusCode": 429,
  "retryAfter": 42
}
```

## Request Timeouts

Every request is subject to a fixed processing timeout, enforced at two layers that share the same 30-second value:

| Layer | Behavior |
|-------|----------|
| Application middleware | Starts a timer when the request enters the handler chain. If no response has been sent after 30 seconds, it responds **408 Request Timeout** and closes the underlying connection so the server slot is freed immediately. |
| HTTP server socket | A 30-second idle timeout on the underlying Node HTTP server, as a fallback in case the application-level timer is bypassed. |

The timeout window is currently a fixed 30 seconds — it is not configurable via an environment variable — and applies uniformly to every route; there is no per-endpoint override.

### 408 response body

The 408 response is written directly by the timeout middleware before the request reaches route handling, so — unlike every other error response documented here — it does **not** use the standard error envelope (no `success`, `errorCode`, `path`, or `timestamp` fields):

```json
{
  "statusCode": 408,
  "error": "Request Timeout",
  "message": "The request exceeded the maximum allowed processing time."
}
```

### Handling 408s

A 408 means the handler was still running past the 30-second window, not that the request was necessarily rejected before doing any work. Treat it as retryable following the same guidance as `SERVICE_UNAVAILABLE` above (exponential backoff; for mutating `POST`/`PUT`/`PATCH` requests, resend the same `Idempotency-Key` so a request that actually completed server-side is not re-executed).

## Pagination

List endpoints that return more than a handful of rows accept `page` and `limit` query parameters and return a paginated envelope instead of a bare array:

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `page`    | integer | `1`  | 1-based. Values below 1 are clamped up to 1. |
| `limit`   | integer | `20` | Clamped to the range `1`-`100`; values outside that range are clamped, not rejected. |

```json
{
  "success": true,
  "data": [ /* items for this page */ ],
  "total": 42,
  "page": 1,
  "limit": 20
}
```

| Field   | Description |
|---------|-------------|
| `data`  | Array of items for the requested page |
| `total` | Total number of items across all pages |
| `page`  | The page number this response corresponds to |
| `limit` | The page size this response used |

Paginated endpoints: `GET /products`, `GET /policies/me`, `GET /claims`, `GET /claims/history/{wallet}`. Some of these also support `?stream=true` (NDJSON, one item per line) as an alternative to the paginated JSON envelope for large result sets — see that endpoint's own `stream` parameter description for details; pagination metadata is then returned via the `X-Total-Count`, `X-Page`, and `X-Limit` response headers instead of the JSON body.

## Error Response Structure (RFC 7807 Problem Details)

All error responses are returned with `Content-Type: application/problem+json` conforming to [RFC 7807](https://datatracker.ietf.org/doc/html/rfc7807). Legacy envelope fields remain present for backward compatibility:

```json
{
  "type": "https://parashield.io/errors/not-found",
  "title": "Not Found",
  "status": 404,
  "detail": "Policy not found",
  "instance": "/api/v1/policies/abc123",
  "success": false,
  "errorCode": "NOT_FOUND",
  "error": "Policy not found",
  "message": "Policy not found",
  "statusCode": 404,
  "path": "/api/v1/policies/abc123",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

### Standard RFC 7807 Members

| Member | Type | Description |
|---|---|---|
| `type` | `string (URI)` | Stable URI reference identifying the error type |
| `title` | `string` | Short human-readable summary of the problem type |
| `status` | `number` | HTTP status code |
| `detail` | `string` | Human-readable explanation specific to this occurrence |
| `instance` | `string (URI)` | Relative or absolute URI identifying the specific request path |
| `errors` | `array` | (Extension) Validation failure details from class-validator |
| `correlationId` | `string` | (Extension) Request correlation ID when available |

### Backward Compatibility Fields (Deprecated)

| Field | Type | Description |
|-------|------|-------------|
| `success` | `boolean` | Always `false` for errors (Deprecated: use `status`) |
| `errorCode` | `string` | Stable machine-readable code (Deprecated: use `type`) |
| `error` | `string` or `object` | Error message string (Deprecated: use `detail`) |
| `message` | `string` | Human-readable message (Deprecated: use `detail`) |
| `statusCode` | `number` | HTTP status code (Deprecated: use `status`) |
| `path` | `string` | Request path (Deprecated: use `instance`) |
| `timestamp` | `string` | ISO-8601 UTC timestamp |
| `retryAfter` | `number` | (Optional) Seconds to wait before retrying on 429 responses |

### Error Codes Reference

| `errorCode` | HTTP Status | When It Occurs |
|-------------|-------------|----------------|
| `VALIDATION_ERROR` | 400 | Request body fails validation rules (missing/invalid fields, wrong types). The `error` field contains validation details |
| `BAD_REQUEST` | 400 | Generic bad request not covered by validation (malformed path param, unsupported value, USDC precision errors) |
| `UNAUTHORIZED` | 401 | Missing or invalid JWT / wallet signature. Include `Authorization: Bearer <token>` or valid wallet headers |
| `FORBIDDEN` | 403 | Authenticated but not allowed (e.g. accessing another wallet's policy, calling operator-only endpoint without API key) |
| `NOT_FOUND` | 404 | Resource does not exist (policy ID, claim ID, oracle key, etc.) |
| `CONFLICT` | 409 | Duplicate resource (e.g. submitting a claim when one is already active for the same policy) |
| `GONE` | 410 | Resource existed but is no longer accessible (e.g. expired policy) |
| `TOO_MANY_REQUESTS` | 429 | Rate limit exceeded (60 requests per minute per IP). Back off and retry after the `retryAfter` value |
| `INTERNAL_ERROR` | 500 | Unexpected server failure. Logged server-side; response omits internal details |
| `SERVICE_UNAVAILABLE` | 503 | Downstream dependency unavailable (database, Redis, Stellar RPC) |

## Error Recovery

Guidance for programmatically recovering from each error, keyed off `errorCode` (not the human-readable `error` message, which may change between versions):

| `errorCode` | Retryable | Recommended recovery |
|-------------|-----------|----------------------|
| `VALIDATION_ERROR` | No | Fix the request body per the validation details in `error`, then resend |
| `BAD_REQUEST` | No | Correct the malformed field/value indicated in `error`, then resend |
| `UNAUTHORIZED` | No | Re-authenticate (refresh the JWT or re-sign the wallet challenge), then resend |
| `FORBIDDEN` | No | Not recoverable by retrying — the caller lacks permission for this resource/action |
| `NOT_FOUND` | No | Verify the ID/path is correct; do not retry against the same path |
| `CONFLICT` | No | Fetch current state first (e.g. existing claim) before deciding whether to resend |
| `GONE` | No | Resource is permanently inaccessible; stop retrying |
| `TOO_MANY_REQUESTS` | Yes | Wait `retryAfter` seconds (from the body) before retrying once |
| `INTERNAL_ERROR` | Yes | Retry with exponential backoff; escalate if it persists across retries |
| `SERVICE_UNAVAILABLE` | Yes | Retry with exponential backoff; check `/api/v1/health` to confirm dependency recovery |

### Retry strategy

For the retryable errors above (`TOO_MANY_REQUESTS`, `INTERNAL_ERROR`, `SERVICE_UNAVAILABLE`):

1. Respect `retryAfter` / `Retry-After` when present instead of retrying immediately.
2. Otherwise back off exponentially (e.g. 1s, 2s, 4s, 8s) with jitter, capped at a small number of attempts.
3. For mutating requests (`POST`/`PUT`/`PATCH`), send the same `Idempotency-Key` header on every retry so a request that actually succeeded server-side but timed out on the client is not re-executed — the API replays the cached response (marked with `X-Idempotent-Replayed: true`) instead of processing it twice. Idempotency keys are cached for 24 hours.
4. Give up and surface the error to the caller once retries are exhausted; non-retryable errors (`VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `GONE`, `BAD_REQUEST`) should never be retried unmodified — they will fail identically every time.

### Validation Errors (400)

When class-validator rejects a request body, the `error` field contains detailed constraint violations:

```json
{
  "success": false,
  "errorCode": "VALIDATION_ERROR",
  "error": {
    "message": ["wallet must be a string", "productId should not be empty"],
    "error": "Bad Request",
    "statusCode": 400
  },
  "statusCode": 400,
  "path": "/api/v1/policies/buy",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

### USDC Precision Validation

All monetary amounts must conform to Stellar USDC precision (7 decimal places maximum). Requests with excessive precision are rejected with `BAD_REQUEST`:

```json
{
  "success": false,
  "errorCode": "BAD_REQUEST",
  "error": "Amount precision at amount exceeds Stellar USDC limit. Maximum 7 decimal places allowed, found 8. Value: \"10.12345678\"",
  "statusCode": 400,
  "path": "/api/v1/policies/buy",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```