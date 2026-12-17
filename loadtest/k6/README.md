# k6 load tests

## Required environment

- `BASE_URL` — base URL of the API to test, e.g. `http://localhost:3001/api/v1`.
  Defaults to `http://localhost:3001/api/v1` if unset.

## Scripts

### smoke.js

Quick smoke test of the `/health` endpoint, intended to gate releases.

Baseline thresholds (test fails if exceeded):
- `http_req_failed`: error rate < 1%
- `http_req_duration`: p95 < 750ms

Run:
```
k6 run loadtest/k6/smoke.js
# or
BASE_URL=http://localhost:3001/api/v1 k6 run loadtest/k6/smoke.js
```

### pool-stress.js

Stresses the database connection pool via `/health` and `/products` under
increasing concurrent load (up to 100 VUs), to evaluate pool exhaustion
behavior under different `DATABASE_CONNECTION_LIMIT` / `DATABASE_POOL_TIMEOUT`
settings.

Baseline thresholds (test fails if exceeded):
- `http_req_failed`: error rate < 5%
- `http_req_duration`: p95 < 1500ms

Run:
```
k6 run loadtest/k6/pool-stress.js
# or
BASE_URL=http://localhost:3001/api/v1 k6 run loadtest/k6/pool-stress.js
```
