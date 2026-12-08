# CF Clearance Scraper

The browser worker uses Camoufox Firefox with its matching Python Playwright
driver. The Docker image includes the pinned Python dependencies and verified
browser archive; browser modes keep the existing HTTP API and encrypted queue.
See the [source replay](docs/camoufox-1000-replay-results-20261027.md) and
[live WAF / Turnstile checks](docs/camoufox-live-modes-e2e-20261027.md) for measured
results and their limits. Deployments require a separate approval.

This library was created for testing and training purposes to retrieve page source, create Cloudflare Turnstile tokens, and create Cloudflare WAF sessions.

Cloudflare protection checks both cookies and request headers. Use the request shapes in this README so the browser-derived headers and cookies stay together. Cookies with `cf` in the name belong to Cloudflare; their purpose and lifetime are described in the [Cloudflare cookie documentation](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/cloudflare-cookies/).

## Sponsor

[![ScrapeDo](src/data/sdo.gif)](https://scrape.do/?utm_source=github&utm_medium=repo_ccs)

## Distributed Architecture

Every replica is a combined API and Worker Pod: it accepts the synchronous HTTP API, runs a dispatcher over two BullMQ queues with shared configurable concurrency, and owns one Camoufox Firefox process.

```mermaid
flowchart LR
    client[Client] --> ingress[Ingress / Service]
    ingress --> podA[Pod A<br/>API + Worker + Camoufox Firefox]
    ingress --> podB[Pod B<br/>API + Worker + Camoufox Firefox]
    ingress --> podC[Pod C<br/>API + Worker + Camoufox Firefox]
    podA <--> redis[(Redis DB 5<br/>BullMQ + encrypted results)]
    podB <--> redis
    podC <--> redis
```

Ingress and the Kubernetes Service distribute HTTP connections. The API Pod that receives a request removes request-only credentials, encrypts the payload with AES-256-GCM, and enqueues it in BullMQ. A Worker in any replica can run the browser job. The result is gzip-compressed, encrypted, stored in Redis, consumed once by the originating API Pod, and returned on the same synchronous HTTP connection. Sticky sessions and a separate asynchronous result API are not required.

The distributed runtime is opt-in and requires Redis: when it is enabled, every replica must use the same Redis DB, queue prefix, queue name, and encryption key. This is what lets Kubernetes distribute incoming HTTP requests across Pods without pinning work to the Pod that accepted the request. See [Single-process mode](#single-process-mode-no-redis) for running without Redis.

Execution has at-least-once semantics. A Worker crash can cause BullMQ to recover and execute a stalled job again, so callers must tolerate a failed in-flight HTTP request and retry when appropriate. Exactly-once execution is not guaranteed.

Accepted requests receive an `X-Request-ID` response header. The same value is used as the BullMQ job ID and appears in the structured `job_enqueued`, `worker_job_started`, `worker_job_completed`, `queue_request_completed`, and `http_request_completed` events. If the enqueue event and Worker events carry different `pod` values, the job was handed off across replicas.

Callers may send `X-Request-Timeout-Ms` as a positive integer remaining budget in milliseconds. It only shortens the configured request deadline (including the source-mode limit); omitting it preserves existing behavior. The shortened absolute deadline is stored in the BullMQ job and governs queue admission, browser work, retries, and cancellation. It does not change the browser timeout or retry count. A short budget may expire during admission or queueing before any browser attempt starts; this returns `REQUEST_TIMEOUT`. Callers should also enforce their own total deadline and close the HTTP request when it expires. Invalid header values return HTTP 400 before enqueueing.

In `turnstile-min` mode, SDK readiness has a 30-second limit, capped by the
remaining browser execution budget. If the SDK does not become ready, the attempt
returns `BROWSER_TIMEOUT` (HTTP 504) with diagnostic stage `script_load` and remains
eligible for the existing bounded retries. After SDK readiness, token waiting uses
the remaining browser budget; the 30-second limit does not apply to that phase.

### Source and token capacity

Browser jobs use two queues: `QUEUE_NAME` for token/WAF work and
`QUEUE_NAME-source` for HTML source work. A single local dispatcher claims jobs
only when a browser execution slot is free. With `WORKER_CONCURRENCY=6` and the
default `SOURCE_RESERVED_SLOTS=1`, concurrent backlogs get five token slots and
one source slot. Either class can borrow every idle slot when the other queue
has no runnable jobs. A running borrowed job completes normally; the next free
slot returns to the class below its reservation. Concurrency one alternates
between backlogged classes. VM WAF jobs retain their separate local runner.

Both queues retain encrypted payloads, cancellation, absolute request deadlines,
BullMQ delayed retries and stalled recovery. The dispatcher renews active job
locks and aborts execution if it loses ownership. Browser disconnect, recycle and
shutdown pause both queues through the existing runtime lifecycle. Queue depth
limits and the existing queue gauges cover the sum of both queues; class gauges
expose waiting, delayed, oldest age and local active jobs with `queue_class` set
to `token` or `source`.

New workers also drain old mixed jobs from the original queue during rollout.
Older workers consume only that queue, so reservations take full effect after
all replicas adopt the new version. During rollback, keep a new worker until the
source queue has drained; older images cannot consume `QUEUE_NAME-source`.
Queue separation does not shorten running browser work or expand the total
capacity. Clients must allow more time than the server deadline: a 30-second
caller still disconnects while waiting behind longer work.

### Single-process mode (no Redis)

Leave `REDIS_HOST` unset (or set `QUEUE_ENABLED=false`) to run one process with
in-process admission. The HTTP layer, health probes, browser manager, native
cfsolve/AWS-WAF engines and shutdown lifecycle are the same code paths; only the
distributed queue is replaced:

- browser work is limited by `BROWSER_LIMIT` and returns `429 QUEUE_FULL` when
  saturated, exactly like queue admission;
- `CFSOLVE_WORKER_CONCURRENCY` and `VM_WORKER_CONCURRENCY` keep their own slots,
  so native jobs never wait for a browser;
- there are no queue retries and no cross-replica fairness, and results never
  leave the process, so a crash loses in-flight work;
- `QUEUE_ENCRYPTION_KEY` is not required.

To force the queue on while keeping a host variable unset is not possible: set
`REDIS_HOST`. Setting `QUEUE_ENABLED=true` without `REDIS_HOST` fails fast.

```bash
CLIENT_KEY=replace_me BROWSER_LIMIT=4 node src/index.js
```

## Local Development

Docker Compose is the recommended local setup:

```bash
docker compose up --build
```

The Compose file starts Redis 6.2 on `127.0.0.1:6379`, disables Redis persistence, waits for its health check, and starts the application with a 1 GiB `/dev/shm`. It contains a valid fixed `QUEUE_ENCRYPTION_KEY` that is clearly marked for local development only. Never reuse that key outside local Compose.

The API is available at `http://localhost:3000`. To stop the application and its disposable Redis instance:

```bash
docker compose down
```

To run from source, use Node.js 20 and start Redis 6.2 or newer first. The application automatically loads the project `.env`; put the two required values there and keep real credentials out of Git:

```bash
npm ci
python3 -m venv .venv-browser
.venv-browser/bin/pip install --timeout 30 --retries 1 -r requirements-browser.txt
.venv-browser/bin/python -m camoufox fetch official/156.0.1-beta.36
openssl rand -base64 32
```

```dotenv
REDIS_HOST=127.0.0.1
QUEUE_ENCRYPTION_KEY=<paste-the-generated-base64-value>
CAMOUFOX_PYTHON=<absolute-project-path>/.venv-browser/bin/python
# Set this to the installed camoufox-bin to pin an explicit executable:
# CAMOUFOX_EXECUTABLE=<absolute-browser-path>/camoufox-bin
```

```bash
npm start
```

If `CLIENT_KEY` is set, each request must include the same key, preferably in the `x-client-key` header, or the API returns 401.

Check local readiness before sending work:

```bash
curl -fsS http://localhost:3000/readyz
curl -fsS http://localhost:3000/health
```

## Production Deployment

Run one Node process per container. Each Pod runs both API and Worker
responsibilities; do not split them into separate Deployments. Start Camoufox at
`WORKER_CONCURRENCY=1` and `BROWSER_RECYCLE_MAX_JOBS=10`, the guarded profile used
in the replay. With three replicas this is **3 replicas × `WORKER_CONCURRENCY=1` = 3 concurrent jobs**.
The capacity formula is:

```text
global browser capacity = replicas × `WORKER_CONCURRENCY`
```

The local Compose profile enforces 0.8 CPU cores, 2 GiB memory, no additional swap,
384 tasks and 256 MiB shared memory. Apply explicit container resource limits and
monitor container/cgroup memory, including Firefox children, when preparing a
production rollout. Node heap metrics alone do not measure browser memory.

In containers with a finite cgroup v2 memory limit, the worker checks total
container memory every 500 ms. At 85% of the limit it stops fetching jobs and
closes Firefox immediately, then resumes with a fresh browser. Interrupted jobs
retain their existing retry policy; single-attempt source requests can return
503. This guard includes Firefox children and Xvfb, and does not change the
configured concurrency or container limits. Observe `browser_memory_pressure`
logs and `cf_clearance_scraper_browser_recycles_total{reason="container_memory"}`.
It cannot prevent an allocation spike that exhausts the remaining headroom
between checks. Hosts without a readable finite cgroup v2 limit keep the
existing job-count and Node-heap recycle triggers.

Once Playwright confirms Firefox is closed, the manager retires references to
that browser's detached operations and logs `browser_operations_retired`.
A leftover JavaScript Promise then cannot block the replacement browser. A
browser close which itself fails or exceeds its deadline still requests process
recovery. See the [Playwright browser close contract](https://playwright.dev/docs/api/class-browser#browser-close).
Existing GitOps environment overrides can retain the old six-context profile;
review those overrides before any approved Camoufox deployment. Increase
concurrency only after measuring that profile under load. Change the Deployment replicas and HPA min/max together
when scaling horizontally so the HPA does not undo the desired replica count.

All replicas must point to the same Redis host, port, DB 5, queue prefix, queue name, and `QUEUE_ENCRYPTION_KEY`. At runtime these are environment variables: Kubernetes may provide them with a plain `value` or a `secretKeyRef`; the application does not distinguish between the two. `QUEUE_ENCRYPTION_KEY` is required, while `CLIENT_KEY` and `AUTH_TOKEN` are optional. If either optional credential is enabled, use the same value on every replica. Do not copy real production values into this README or command examples. Rotating the queue key requires draining existing jobs and results because old ciphertext cannot be read with a new key.

Production uses three replicas, a rolling strategy with `maxUnavailable: 0` and `maxSurge: 1`, topology spread across nodes, and a PDB with `maxUnavailable: 1`. The chart spends the first 30 seconds in its `preStop` hook before delivering `SIGTERM`, and the application then reserves up to 270 seconds for shutdown, so `315 = 30 + 270 + 15` gives the Kubernetes termination grace period a 15-second margin. Use a memory-backed `/dev/shm` volume (256 MiB in the guarded local profile) and keep the Ingress read/send timeout at 270 seconds. Local Compose keeps a 280-second `stop_grace_period` because it does not run the Kubernetes `preStop` hook.

The deployment source of truth is [`teams/crawler/prod-core/cf-clearance-scraper-prod.yaml`](https://github.com/jobright-ai/kubernetes/blob/main/teams/crawler/prod-core/cf-clearance-scraper-prod.yaml) in `jobright-ai/kubernetes`. In steady state, the parent and child Argo CD Applications use automated sync, so merging a GitOps image or configuration change is a deployment action. Build and verify the immutable application image first, then update both the image-updater tag and `deployment.image.tag` in the same reviewed GitOps change.

### Redis Requirements

Redis 6.2 or newer is required because result consumption uses `GETDEL`. BullMQ recommends a `noeviction` max-memory policy. If an existing shared Redis deployment intentionally uses an eviction policy such as `allkeys-lru`, monitor `used_memory / maxmemory`, `evicted_keys`, queue failures, and result availability. The application rejects new work at `REDIS_MEMORY_REJECT_PERCENT` (85% by default), but that admission guard does not change the Redis eviction policy.

Never use `FLUSHDB`, `FLUSHALL`, or broad wildcard deletion for routine cleanup. Queue metadata and encrypted results use bounded retention and TTLs.

### Timeout Budget

The browser work and outer response budgets must stay ordered:

| Budget | Value | Purpose |
|---|---:|---|
| Global queue wait | 110 seconds | Maximum time waiting for any Worker |
| Browser execution | 120 seconds | Maximum time for one browser attempt |
| Browser cleanup | 10 seconds | Separate bound for Page, navigation, context, and timed-out operation cleanup |
| Application request deadline | 250 seconds | End-to-end application deadline |
| Node HTTP request-receive timeout | 185 seconds | Maximum time Node allows to receive the complete client request; this is not a response-processing deadline |
| Ingress read/send timeout | 270 seconds | Outer proxy budget for the synchronous response |

The execution constraint is `110 + 120 < 250`, and the 270-second Ingress budget remains outside the application deadline. Cleanup gets a separate 10-second bound so an expired browser operation cannot leave an unbounded close promise behind; a cleanup timeout drains the local Worker and recycles Camoufox Firefox before work resumes. Node's `server.requestTimeout=185000` is a separate inbound request-receive guard, not another response deadline. Every queue wait, retry, and browser execution remains bounded by the absolute 250-second request deadline.

### Kubernetes Probes

Use the dedicated probe endpoints, not `/health`:

| Endpoint | Probe | Success condition |
|---|---|---|
| `/startupz` | startup | HTTP is listening and Redis, Queue, QueueEvents, and Worker have started |
| `/readyz` | readiness | Startup conditions hold, runtime components are ready, and the Pod is not draining |
| `/livez` | liveness | The Node process is alive |

`/startupz` and `/readyz` return 503 until their conditions are met. `/readyz` also returns 503 during graceful shutdown so the Service stops routing new requests before the Worker is closed. Redis high-water admission can reject new requests with 503 even while `/readyz` remains 200: readiness requires Redis connectivity, but intentionally does not use the memory admission flag. `/health` always returns 200 with a diagnostic snapshot, even when a dependency is unavailable, so it is not a traffic-control probe.
Before a browser smoke test, additionally require `runtime.browserReady` and
`runtime.workerReady` in that snapshot. The VM path can remain available while
Firefox is starting or recycling.

### HTTP Error Contract

| HTTP status | Meaning |
|---:|---|
| 400 | Invalid request; no job was queued |
| 401 | Authentication failed; no job was queued |
| 429 | The global waiting limit was reached, or the job waited more than 110 seconds; honor `Retry-After` |
| 503 | Redis is unavailable, Redis crossed its memory high-water mark, the browser is temporarily unavailable, or a completed result is unavailable; there is no local fallback |
| 504 | Browser execution or the application deadline expired (150 seconds for source, 250 seconds otherwise) |
| 500 | An unknown Worker error occurred; the existing `{code, message}` response shape is retained |

### Metrics

Prometheus metrics are exposed at `/metrics`. The most useful families and their multi-Pod aggregation are:

| Metric | Recommended view |
|---|---|
| `cf_clearance_scraper_queue_waiting_jobs` | `max` across Pods; global Redis queue depth |
| `cf_clearance_scraper_queue_delayed_jobs` | `max` across Pods; global delayed jobs |
| `cf_clearance_scraper_queue_oldest_wait_seconds` | `max` across Pods |
| `cf_clearance_scraper_redis_memory_ratio` | `max` across Pods; every replica observes the same Redis instance |
| `cf_clearance_scraper_worker_active_jobs` | `sum` for global active browser work; retain `pod` for balance analysis |
| `cf_clearance_scraper_http_requests_in_flight` | `sum` for current synchronous requests |
| `cf_clearance_scraper_browser_ready` | compare the per-Pod values with the desired replica count |
| `cf_clearance_scraper_http_requests_total` | `sum(rate(...))` or `sum(increase(...))` by `outcome` |
| `cf_clearance_scraper_jobs_completed_total` / `cf_clearance_scraper_jobs_failed_total` / `cf_clearance_scraper_jobs_stalled_total` | `sum(rate(...))` or `sum(increase(...))`, optionally by Pod and attempt |
| `cf_clearance_scraper_browser_restarts_total` / `cf_clearance_scraper_redis_connection_errors_total` | `sum(increase(...))` over the incident window |
| `cf_clearance_scraper_process_resident_memory_bytes` / `cf_clearance_scraper_nodejs_heap_size_used_bytes` / `cf_clearance_scraper_nodejs_external_memory_bytes` | retain `pod`; distinguish Node heap growth from total RSS |
| `cf_clearance_scraper_browser_contexts` / `cf_clearance_scraper_browser_pages` / `cf_clearance_scraper_browser_targets` / `cf_clearance_scraper_browser_disconnect_listeners` | retain `pod`; these should return to the browser-generation baseline after work drains |
| `cf_clearance_scraper_browser_pending_cleanups` / `cf_clearance_scraper_browser_pending_operations` / `cf_clearance_scraper_browser_cleanup_total` | pending resources, request operations that outlived their deadline, and bounded cleanup outcomes |
| `cf_clearance_scraper_browser_generation` / `cf_clearance_scraper_browser_jobs_since_restart` / `cf_clearance_scraper_browser_recycles_total` | correlate memory with controlled Camoufox Firefox recycling |
| `cf_clearance_scraper_queue_wait_seconds` / `cf_clearance_scraper_job_execution_seconds` / `cf_clearance_scraper_request_duration_seconds` | histogram p95/p99 from the `_bucket` series |
| `cf_clearance_scraper_job_errors_total` | `sum(rate(...))` by `mode`, `attempt`, `error_code`; original execution errors remain visible when a retry is denied |
| `cf_clearance_scraper_retry_budget_decisions_total` | group by `mode`, `stage`, `decision`; `after_failure` and `before_execution` are separate admission checks, not distinct requests |
| `cf_clearance_scraper_worker_remaining_budget_seconds` | remaining request budget when each attempt is claimed; histogram by mode and attempt |
| `cf_clearance_scraper_token_attempts_total` | endpoint attempts by `mode`, `attempt`, `outcome`, last `stage` and last SDK `script_status`; use failure stages to separate script transport from token waiting |
| `cf_clearance_scraper_token_stage_duration_seconds` | phase histogram by mode, attempt and overall endpoint outcome; navigation, script loading (minimal mode), and token waiting |
| `cf_clearance_scraper_token_activity_total` | SDK response/407 counts, request failures, clicks, solver/page errors and widget callbacks by bounded `event`; counts events, not distinct requests |
| `cf_clearance_scraper_token_widget_error_attempts_total` | attempts reporting a widget error, grouped by last observed code (`300010`, `300030`, `600010`, or `other`); exact other codes remain in logs |
| `cf_clearance_scraper_container_memory_used_bytes` / `cf_clearance_scraper_container_memory_limit_bytes` | whole-container cgroup v2 memory, including Firefox and Xvfb; starts at zero until a finite sample is available and retains its last sample if a later read or scrape-time collection fails |

The importable [Grafana dashboard](docs/cf-clearance-scraper-grafana-dashboard.json) contains the standard queue, browser, request, result, and Redis views. The [distributed rollout and rollback runbook](docs/distributed-rollout-runbook.md) contains deeper acceptance and rollback checks, but release-specific sync and credential-source instructions must always be checked against the current GitOps manifest linked above.

Token attempt success means the endpoint returned a token and its cleanup succeeded;
it does not prove result persistence, final HTTP delivery, or provider authentication.
Retries count as separate attempts. Browser-not-ready failures before entering an
endpoint remain in `job_errors_total`, without a token diagnostic snapshot.
Missing phase durations are omitted rather than recorded as zero. Attempt and
phase series appear after their first observation; activity and widget-error
counters are initialized to zero for each supported token mode. Phase timings
come from the endpoint operation and can include abort settling; use existing
cleanup metrics for cleanup time. `script_status` is the last SDK response grouped
as `1xx`/`2xx`/`3xx`/`4xx`/`5xx`, with `401`, `403`, `407`, `429` separate, `none`
when absent and `other` when invalid. `script_407_responses` retains every observed
SDK 407 even when the last response is 200; it does not identify the cause of 407.
The first attempt's `queue_wait_seconds` measures initial wait; later attempts
measure elapsed time since the original enqueue, including earlier execution and
backoff. Filter `attempt="1"` when diagnosing initial queue saturation.

Example PromQL (Mimir tenant `cloud`; select the intended app):

```promql
sum by (mode, attempt, stage, script_status) (rate(cf_clearance_scraper_token_attempts_total{app="cf-clearance-scraper-prod",outcome="failure"}[5m]))
histogram_quantile(0.95, sum by (le, mode, attempt, stage) (rate(cf_clearance_scraper_token_stage_duration_seconds_bucket{app="cf-clearance-scraper-prod"}[5m])))
sum by (mode, event) (rate(cf_clearance_scraper_token_activity_total{app="cf-clearance-scraper-prod",event=~"script_responses|script_407_responses|widget_errors|widget_timeouts"}[5m]))
```

Metrics use bounded labels without hostnames, URLs, IDs, proxy sessions or tokens.
For a specific target such as JobDiva, filter the sanitized `urlHostname` in Loki.

### Structured Logs

Application events are structured JSON and deliberately omit request payloads, proxy credentials, client keys, encryption keys, and scraped results. Camoufox Firefox's launcher can also emit plain-text diagnostics. Use `requestId`/`jobId` to follow one request across Pods:

```text
API Pod:    job_enqueued -> queue_request_completed -> http_request_completed
Worker Pod: worker_job_started -> worker_job_completed
```

The API and Worker Pod names may differ; that is expected and proves the Redis-backed handoff is operating. Treat `worker_job_failed`, `http_request_failed`, `jobs_stalled_total`, browser reconnects, Redis connection errors, and sustained queue age as actionable signals.

`worker_retry_budget` records `stage`, `decision`, `remainingBudgetMs` and
`requiredBudgetMs`. A retry must fit one configured browser execution plus cleanup;
the check after failure also includes its BullMQ backoff. A second check before
execution accounts for time spent re-queued. Insufficient budget ends the job with
HTTP 504, `errorCode=RETRY_BUDGET_EXHAUSTED`, `retryable=false`. The worker failure
log retains the original error in `lastErrorCode`. This conservative policy can
reject retries that might have succeeded faster than the full execution window;
measure final returns as well as avoided work.

`token_execution_finished` records the last `stage` (`context`, `navigation`,
`script_load`, `token_wait`, `token_read`, or `completed`), phase durations, failed request
count, Turnstile script HTTP status when observed, script errors and solver activity.
These observations narrow a timeout; they do not establish proxy or challenge root
cause by themselves. `stage` is the last reached stage; an error can occur during
cleanup even after `completed`, so also check `outcome`/`errorCode`. The script status is the last observed matching
response, and failed-request counts can include requests aborted during context
cleanup. `challengeScriptResponses` and `challengeScript407s` retain SDK response
and 407 counts across the attempt. `browser_memory_pressure` includes whole-container bytes,
limit, recycle reason and browser generation. Tokens, page contents, request IDs
and URLs are never Prometheus labels; token values and proxy credentials are not logged.

Example Loki queries (tenant `cloud`; use the actual application label):

```logql
{app="cf-clearance-scraper-prod"} | json | event="worker_retry_budget" | decision="rejected"
{app="cf-clearance-scraper-prod"} | json | event="token_execution_finished" | stage!="completed"
{app="cf-clearance-scraper-prod"} | json | event="browser_memory_pressure"
{app="cf-clearance-scraper-prod"} | json | requestId="<request-id>"
```

For a caller with a 160-second read timeout, a local candidate is
`REQUEST_DEADLINE_MS=150000`, `QUEUE_WAIT_TIMEOUT_MS=75000`,
`BROWSER_TIMEOUT_MS=60000`, `BROWSER_CLEANUP_TIMEOUT_MS=10000` and
`SOURCE_QUEUE_WAIT_TIMEOUT_MS=75000`. This reserves 15 seconds after the first
queue and execution windows; it does not guarantee room for a retry. These are
experiment settings, not changed runtime defaults. Production environment overrides
must be updated separately after the candidate is validated and deployment approved.

### Testing

Run the default test suite after installing locked dependencies:

```bash
npm ci
npm test
```

Run the real Redis integration suite against its isolated Redis 6.2 container:

```bash
docker compose -f docker-compose.test.yml up -d --wait redis-test
npm run test:integration
docker compose -f docker-compose.test.yml down
```

These integration tests cover reserved/borrowed slots, encrypted one-shot results, cancellation, stalled-job recovery, cross-replica handoff, and the 3 × 6 concurrency boundary.

Run the isolated Camoufox memory stress test against its loopback-only fixture
server. The default executes 1,000 source requests at concurrency one and recycles
every ten settled jobs. It measures Node heap growth and browser resource cleanup;
monitor Firefox children via container/cgroup memory alongside it. Use explicit
CPU/memory limits for any stress run. Set `STRESS_REQUESTS` to bound the request count.

```bash
CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
CAMOUFOX_EXECUTABLE=/opt/camoufox-browser/camoufox-bin \
BROWSER_HEADLESS=true \
BROWSER_DISABLE_XVFB=true \
npm run stress:browser-memory
```

Set `STRESS_PROFILE=mixed` to cycle success, browser-timeout, and caller-abort cases. The harness always starts its own target on `127.0.0.1`; it does not accept an external target URL or connect to Redis.

For external E2E, put `E2E_BASE_URL` and the optional `CLIENT_KEY` in the project `.env`, then run:

```bash
npm run test:e2e
```

The external suite targets an already-running service and never boots a local application, browser, or Redis. `E2E_BASE_URL` may be the service origin or the full scraper endpoint. The suite exercises all four modes with a 270-second Jest budget; without `E2E_BASE_URL`, all external cases are explicitly skipped.

## Environment Variables

The table below lists the project's supported runtime configuration variables. The application intentionally fails fast if any removed legacy name is present: `browserLimit`, `timeOut`, `queueTimeout`, `authToken`, or `clientKey`. Unknown environment variables are otherwise ignored; `HOSTNAME` is used only to label structured logs.

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `3000` | HTTP listen port |
| `QUEUE_ENABLED` | `true` when `REDIS_HOST` is set | Force the distributed runtime on or off |
| `REDIS_HOST` | unset (single-process mode) | Redis host shared by every replica; enables the queue |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_DB` | `5` | Redis logical database |
| `QUEUE_PREFIX` | `cfcs` | BullMQ key prefix shared by every replica |
| `QUEUE_NAME` | `cf-clearance-scraper-v1` | BullMQ queue name; must not contain `:` |
| `BROWSER_LIMIT` | `4` | Concurrent browser jobs in single-process mode |
| `WORKER_CONCURRENCY` | `1` | Concurrent browser jobs per Pod across both queues |
| `SOURCE_RESERVED_SLOTS` | `1` (`0` at concurrency one) | Source reservation; remaining slots protect token/WAF work, and idle slots can be borrowed |
| `VM_WORKER_CONCURRENCY` | `2` | Concurrent VM solver child processes per Pod, independently bounded from browser work |
| `CFSOLVE_WORKER_CONCURRENCY` | `1` | Concurrent native Cloudflare source jobs per Pod, separate from AWS VM and browser work |
| `CFSOLVE_BIN` | `/opt/cfsolve/cfsolve-source` | Absolute native runner path; override for local builds |
| `CFSOLVE_PROFILE` | `/opt/cfsolve/profiles/safari-26-ios.json` | Absolute bundled profile path, with its referenced answer files |
| `QUEUE_MAX_WAITING` | `100` | Soft global limit for waiting jobs |
| `QUEUE_WAIT_TIMEOUT_MS` | `110000` | Maximum queue wait |
| `BROWSER_TIMEOUT_MS` | `120000` | Maximum browser execution time |
| `BROWSER_CLEANUP_TIMEOUT_MS` | `10000` | Separate Page, navigation, context, and operation cleanup/drain bound |
| `REQUEST_DEADLINE_MS` | `250000` | End-to-end request deadline |
| `JOB_ATTEMPTS` | `2` | Maximum BullMQ execution attempts |
| `JOB_BACKOFF_MS` | `1000` | Retry backoff for transient failures |
| `RESULT_TTL_SECONDS` | `60` | Encrypted result-key lifetime |
| `MAX_RESULT_BYTES` | `10485760` | Maximum uncompressed result size (10 MiB) |
| `RESULT_COMPRESSION` | `gzip` | Result compression; only `gzip` is accepted |
| `REDIS_MEMORY_REJECT_PERCENT` | `85` | Redis utilization at which new work is rejected |
| `QUEUE_ENCRYPTION_KEY` | required | Canonical Base64 encoding of exactly 32 bytes; every replica must use the same value |
| `CLIENT_KEY` | unset | Optional client key accepted in headers, request body, or query string |
| `AUTH_TOKEN` | unset | Optional token matched against the request body's `authToken` field |
| `BROWSER_HEADLESS` | `false` | Browser headless mode; use `false` for headed Camoufox Firefox under Xvfb |
| `BROWSER_DISABLE_XVFB` | `false` | Whether to disable Xvfb |
| `CAMOUFOX_PYTHON` | `/opt/camoufox/bin/python` | Python interpreter with `requirements-browser.txt` installed |
| `CAMOUFOX_EXECUTABLE` | `/opt/camoufox-browser/camoufox-bin` in the image | Pinned native Camoufox executable; otherwise use the Python package's installed browser |
| `BROWSER_LOCALE` | `en-US` | Browser locale used by the native fingerprint generator |
| `NODE_OPTIONS` | `--max-old-space-size=384` in the image | Node heap cap, applied before process startup |
| `BROWSER_RETRY_DELAY_MS` | `3000` | Delay before retrying Camoufox Firefox startup |
| `BROWSER_RECYCLE_MAX_JOBS` | `10` | Settled jobs per Camoufox Firefox generation before a drain-and-recycle |
| `BROWSER_RECYCLE_HEAP_USED_BYTES` | `268435456` | Node heap-used threshold that requests one drain-and-recycle; the heap trigger re-arms after usage falls below 80% of the threshold |

The timeout values are validated at startup: `QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS` must be less than `REQUEST_DEADLINE_MS`. The encryption key must decode canonically to exactly 32 bytes. The browser and Python executable paths are validated before startup when explicitly configured.

## Browser Startup Notes

For Kubernetes deployments that solve Cloudflare Turnstile or WAF flows, run Camoufox Firefox as a headed browser under Xvfb:

```bash
BROWSER_HEADLESS=false
BROWSER_DISABLE_XVFB=false
```

The image pins Camoufox Python 0.5.8, Playwright 1.62.0, fpgen 1.3.0 and the
Linux x86_64 Firefox 156.0.1-beta.36 browser archive, verified by SHA-256. Node
loads the official Playwright package bundled with the pinned Python package so
the launch protocol and browser match. No Chromium backend is installed.
The image also preinstalls Camoufox's pinned `model-2/2026` fingerprint data with
archive/member verification, so the non-root worker does not fetch a model at
startup. Browser fixtures can therefore run with container networking disabled.

The browser runs headed under Xvfb by default. The entrypoint reserves a free
display; SIGTERM reaches Node first, and Xvfb stays alive while active work drains.
The native fingerprint uses a Windows identity, `en-US` and humanized mouse
movement, with cross-origin challenge interaction enabled. Each request's `proxy`
field still supplies its own server and credentials to an isolated context.

If startup fails, check `browser_connect_started`, `browser_connect_failed`, and `browser_ready`, then confirm the configured executable and `DISPLAY`. Native browser launch has a 30-second deadline; the manager retries after `BROWSER_RETRY_DELAY_MS`. Keep `/dev/shm` large enough and provide sufficient CPU and memory. The Redis queue, deadlines, browser recycling, API response semantics, and AWS WAF VM engine are unchanged.

## API

All clearance work uses the synchronous endpoint `POST /cf-clearance-scraper`. The JSON body requires `url` and `mode` and rejects unknown fields.

| Mode | Additional input | Result |
|---|---|---|
| `source` | optional `readyClass` for browser source or `engine: "cfsolve"` for enabled source hosts | Page HTML in `source` |
| `turnstile-min` | `siteKey`, optional `action` | Turnstile `token` using the minimal render path |
| `turnstile-max` | none | Turnstile `token` after loading the full page |
| `waf-session` | optional `engine`: `browser` (default) or `vm` | `cookies`, `headers`, and `engine_used` |

`source` follows main-document redirects and waits for DOM readiness. Its response is
`{ source, code, status, finalUrl }`: `code` and `status` both contain the target's
HTTP status (including 403, 404, 410, or 5xx), and the API uses that same HTTP status.
`finalUrl` is the document URL after navigation. Existing callers can keep reading
`source` and `code`; callers that need redirect-aware parsing should use `finalUrl`.
Subresource and iframe responses never determine the result.
Browser source accepts one optional CSS class name in `readyClass`. For an HTTP 200
document, capture waits under the existing deadline until an element with that class
appears. Other response statuses do not require the class. The browser waits through
an HTTP 202 document marked with the AWS challenge response header.

Recognized Cloudflare challenge pages remain pending within the browser timeout.
If they do not clear, the API returns HTTP 504 with
`errorCode: "SOURCE_CHALLENGE_TIMEOUT"`, `retryable: false`, and no `source`.
Navigation failures similarly use `SOURCE_NAVIGATION_FAILED`; browser timeouts use
`BROWSER_TIMEOUT`. A normal page containing a Turnstile widget is not automatically
treated as a challenge. Challenge detection is based on known markers, not a
guarantee that every protection provider or custom block page can be recognized.

For `source` only, `SOURCE_REQUEST_DEADLINE_MS` defaults to 150000 and
`SOURCE_QUEUE_WAIT_TIMEOUT_MS` to 10000, each capped by its general timeout.
The default browser execution timeout is 120000. The total deadline includes
queueing, execution, and result handling, leaving margin before a 160-second caller
timeout. Source jobs make one BullMQ attempt, regardless of `JOB_ATTEMPTS`, because
existing callers already retry. Other modes retain their configured deadlines and
attempt counts. Caller retry policy is unchanged by this service release.

The `source_navigation_finished` log includes request/job IDs, attempt, last main
document status, redirect flag, challenge marker/history, first-response and DOM
timings, and classified navigation errors. Target and final URLs are logged only as
origins/hostnames; paths, queries, credentials, and HTML are excluded. The complete
final URL is available in the successful API result, not the logs.

Challenge activity counters include `solverChecks`, `controlDetections`,
`clickAttempts`, `clickDispatched`, `clickErrors`, `solverErrors`,
`pageScriptErrors`, and `navigationsAfterClick`. These observe the existing solver;
they do not add clicks. A dispatched click is not evidence that Cloudflare accepted
it. Control detections count observations, not unique widgets; iframe/element
bounding-box failures inside the dependency may still be swallowed before a click.

Optional `SOURCE_FAILURE_SCREENSHOT_DIR` enables local challenge screenshots near
the browser deadline. Sampling is limited to one attempt per minute per process,
retains at most five matching files in that directory, and uses restrictive file
permissions. Successful requests discard their sample. Logs contain only the
generated `screenshotId`; images are not returned through the API or sent to an
external service. Leave this unset when image capture is not needed.

To reuse an existing display such as `DISPLAY=:10`, set `BROWSER_DISABLE_XVFB=true` and `BROWSER_HEADLESS=false`. Headless mode accepts `true` and the legacy values `new` and `shell`; these become Firefox's boolean headless mode.

Run the deterministic real-Camoufox Firefox source regression cases without external sites:

```bash
RUN_SOURCE_BROWSER_INTEGRATION=true npm test -- --runInBand tests/sourceBrowser.integration.test.js tests/browserModes.integration.test.js
```

Configure `CAMOUFOX_PYTHON`, `CAMOUFOX_EXECUTABLE`, `BROWSER_HEADLESS`, and `BROWSER_DISABLE_XVFB` as needed for
the local browser. Fixtures cover normal/error responses, redirects, challenge
navigation, timeout, cancellation, and return of page/context counts to baseline.

The optional `proxy` object accepts `host`, `port`, `username`, and `password`. When `CLIENT_KEY` is configured, lookup order is `x-client-key`, `x-api-key`, body `clientKey`, then query `clientKey`; the header is recommended. `AUTH_TOKEN`, when configured, is matched only against body `authToken`. Request-only credentials are removed before the encrypted payload is queued.

`engine: "browser"` uses Camoufox Firefox. `engine: "vm"` solves AWS WAF's JavaScript challenge in a one-request child process with a 96 MiB V8 heap and a 60-second hard deadline; it does not acquire a Camoufox Firefox context. The VM engine currently uses a direct connection and rejects `proxy` instead of silently ignoring it.
The VM engine accepts both inline challenge inputs and SDK `/inputs?client=browser` responses, including first-round challenges without an HMAC. It forwards the page's JSON `gokuProps` to verification and validates challenge inputs again on subsequent rounds.
VM requests use a bounded in-process runner while browser-backed requests keep the existing BullMQ worker. They remain available while Camoufox Firefox is starting, reconnecting, or recycling; browser readiness stays visible in health diagnostics without blocking the VM path.

VM failures retain `errorCode: "AWS_WAF_VM_FAILED"` and return a specific, service-defined `message` (for example, `AWS WAF signal identifier was not found`). The same message is recorded in `http_request_failed` logs with the request ID. Unknown exceptions and raw child output remain behind the generic error message so response bodies, URLs, and credentials are not exposed.

### Native Cloudflare source engine

Use `{"mode":"source","engine":"cfsolve","url":"https://careers.cognizant.com/global-en/jobs"}`
on the same authenticated endpoint. This opt-in engine accepts credential-free HTTPS URLs.
The service has no employer/domain allowlist: callers configure which sources use it.
The response preserves `finalUrl`, including cross-host redirects, so callers must verify
job identity before interpreting the page. It runs cfsolve revision
`19efa31656328528457376ae0895a61164b22da0` in a native child process and returns
`{source, code, status, finalUrl, engine_used: "cfsolve"}`. Normal pages do not need a
challenge or clearance cookie; target error statuses, including 404 and 410, are
preserved. Challenge failures do not return HTML as successful results.

If a native attempt fails, the same authenticated request falls back once to the
existing distributed source browser queue, with the same URL and proxy. Half of
the shared request deadline is reserved for browser recovery; queue waiting,
native execution and browser execution cannot extend that deadline. Cancellation
and invalid redirect targets do not trigger recovery. Genuine target 404/410 responses
remain target responses and do not trigger recovery.

A recovered response has `engine_used: "browser"` and
`fallback: {from: "cfsolve", to: "browser", attempted: true, error: {...}}`.
The nested error retains `errorCode`, `message`, `retryable` and `errorDetails`.
If recovery also fails, its error is the top-level HTTP error and the same
`fallback.error` preserves the original native failure. If the shared deadline
has already elapsed, `attempted` is false and no browser job is submitted.

Native `errorDetails` contains a classified `kind` and `stage`, plus
`upstreamStatus` when the solver reports an HTTP block or challenge. Rejected
answers retain the payload stage (`initial`, `probes`, `interaction`,
`orchestrator`, or `clearance`). Blocked, rejected, unsupported, network,
configuration, diagnostic-sink and still-challenged results have distinct
`CFSOLVE_*` error codes. Unexpected native exits retain an exit code or signal.
These diagnostics contain only known enums and numbers, without native error
messages, headers, proxy credentials, or challenge bodies. The same safe fields
are recorded in `cfsolve_fallback_started` / `cfsolve_fallback_finished` logs.

The native engine fetches HTTP HTML and does not execute the target website's
business JavaScript. Browser-backed requests keep their existing behavior. This
native worker keeps a bounded, in-memory `cf_clearance` cache. Entries are
isolated by HTTPS origin, profile and complete proxy route (including proxy
credentials), capped at 128 entries and the earlier of cookie expiry or five
minutes. Cache hits do not renew that lifetime. Cookies stay inside the worker;
business/login cookies and HTML are not cached or returned as session metadata.
Workers do not share tokens through Redis or across Pods, so a token does not
move to another worker's egress.

Concurrent cold requests for one key wait for its first acquisition, then fetch
their own URLs. A rejected cached cookie is invalidated and refreshed at most
once within the original native budget; failures still enter the existing
browser recovery path. Cancellation of a waiter does not cancel its acquisition
owner. `cf_clearance_scraper_cfsolve_session_cache_total{event}` exposes bounded
`hit`, `miss`, `wait`, `store`, `refresh` and `evict` counters without target or
credential labels.

`CFSOLVE_WORKER_CONCURRENCY` defaults to `1` per process. Its admission queue is
separate from AWS VM and browser capacity, using the existing queue waiting limit.
Queue wait and execution share the smaller of the source deadline, general request
deadline and optional `X-Request-Timeout-Ms` header. A disconnected caller or expired
deadline kills the native process; its slot is retained until process termination.
The existing proxy object is supported and forwarded through stdin. All challenge
requests use the same proxy and bundled iOS Safari profile.

The image builds the locked Rust runner and packages its complete profile directory.
For a local build, use `cargo build --release --locked` in `native/cfsolve-runner`
with the pinned Rust toolchain, CMake, a C/C++ compiler and libclang. Override
`CFSOLVE_BIN` and `CFSOLVE_PROFILE` with absolute paths when running outside the image.
The profile's two referenced answer files must remain beside the profile.

`cf_clearance_scraper_cfsolve_requests_total{outcome,status_class}` counts native
executions; `cf_clearance_scraper_cfsolve_execution_seconds{outcome}` measures execution
time. A delivered target 404/410 is an engine success with `status_class="4xx"`.
Timeout, cancellation, configuration and challenge failures retain classified errors;
raw native diagnostics, payloads and proxy credentials are not returned in public errors.

## Create Cloudflare WAF Session

By creating a session as in the example, you can send multiple requests to the same site without being blocked. Since sites may have TLS protection, it is recommended to use it with the library in the example.

If you didn't set `CLIENT_KEY`, you can omit the `x-client-key` header in the examples below.

If you want to use a proxy, add a `proxy` object to the JSON body:

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://example.com","mode":"source","proxy":{"host":"127.0.0.1","port":3000,"username":"username","password":"password"}}'
```

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://nopecha.com/demo/cloudflare","mode":"waf-session"}'
```

For an AWS WAF token without a browser:

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://careers.ibm.com/en_US/careers/SearchJobs/?jobOffset=0","mode":"waf-session","engine":"vm"}'
```

## Create Turnstile Token with Little Resource Consumption

This endpoint generates a Cloudflare Turnstile token while blocking the original page resources and replacing the page with a minimal Turnstile render page. The request must include the site's `siteKey`.

If the original widget sets an `action`, include the same value in this request.
Only `turnstile-min` accepts this field; it must contain 1–32 letters, digits,
underscores, or hyphens. Omitting it preserves the existing render behavior.
The URL must use the widget's page origin, rather than the API endpoint that will
receive the token. The response remains `{ "token": "...", "code": 200 }`.

For JobDiva, the current portal widget uses `action: "portal"`. A token alone is
insufficient: `auth/a` also requires a `fingerprint` header. Keep the same
fingerprint and Turnstile token on subsequent API requests, together with the
returned auth `token` and `portalID`. The token response is separate from a
`source` response; callers must attach it to their API request instead of
attempting to parse it as page HTML. See the
[bounded JobDiva validation](docs/jobdiva-turnstile-validation-20261028.md) for
tested behavior and remaining crawler integration work.

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://turnstile.zeroclover.io/","siteKey":"0x4AAAAAAAEwzhD6pyKkgXC0","mode":"turnstile-min"}'
```

## Creating Turnstile Token with Full Page Load

This request loads the full page in a real browser, resolves Turnstile, and returns the token.

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://turnstile.zeroclover.io/","mode":"turnstile-max"}'
```

## Getting Page Source from a Site Protected with Cloudflare WAF

This request returns the source of a site protected with Cloudflare WAF.

```bash
curl -sS -X POST "http://localhost:3000/cf-clearance-scraper" \
  -H "content-type: application/json" \
  -H "x-client-key: your_client_key" \
  --data-raw '{"url":"https://nopecha.com/demo/cloudflare","mode":"source"}'
```

## Quick Questions and Answers

### Does It Open A New Browser On Every Request?

No. Each Pod owns one Camoufox Firefox process. A fresh isolated browser context is created for each job and closed when the job finishes.

### How Do I Change Concurrency?

Set `WORKER_CONCURRENCY` to the safe number of browser contexts per Pod. For horizontal scale, update the Deployment replica count and HPA min/max together in GitOps. Total capacity is their product.

### How Do I Add Authentication To The API?

Set `AUTH_TOKEN` to require the matching body token. Set `CLIENT_KEY` to require the same client key in `x-client-key` (recommended), `x-api-key`, the request body, or the query string.

### How Do I Change Timeouts?

Set `QUEUE_WAIT_TIMEOUT_MS`, `BROWSER_TIMEOUT_MS`, and `REQUEST_DEADLINE_MS` while preserving the validated timeout budget documented above.

## Disclaimer of Liability

This repository was created purely for testing and training purposes. The user is responsible for any prohibited liability that may arise from its use.
The library is not intended to harm any site or company. The user is responsible for any damage that may arise.
Users of this repository are deemed to have accepted this disclaimer.
