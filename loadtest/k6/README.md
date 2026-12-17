# k6 Load Tests

## Prerequisites

- [k6](https://k6.io/docs/get-started/installation/) installed locally.
- The API running and reachable (defaults assume `http://localhost:3001/api/v1`).

## Environment variables

| Variable   | Required | Default                        | Used by                          |
|------------|----------|---------------------------------|-----------------------------------|
| `BASE_URL` | No       | `http://localhost:3001/api/v1` | `smoke.js`, `pool-stress.js`      |

## Scripts

### `smoke.js`

Quick health-check run: ramps to 25 VUs over ~2 minutes and hits `/health`,
checking that rate-limit headers are present.

Baseline thresholds (the run fails if either is breached):

- `http_req_failed`: error rate `< 1%`
- `http_req_duration`: p95 `< 750ms`

```sh
k6 run loadtest/k6/smoke.js
# or against a different target:
BASE_URL=http://localhost:3001/api/v1 k6 run loadtest/k6/smoke.js
```

### `pool-stress.js`

Stresses the database connection pool (see #676): ramps up to 100 VUs against
`/health` and `/products` to evaluate pool exhaustion behavior under
different `DATABASE_CONNECTION_LIMIT` / `DATABASE_POOL_TIMEOUT` settings.

Baseline thresholds (the run fails if either is breached):

- `http_req_failed`: error rate `< 5%`
- `http_req_duration`: p95 `< 1500ms`

```sh
k6 run loadtest/k6/pool-stress.js
```
