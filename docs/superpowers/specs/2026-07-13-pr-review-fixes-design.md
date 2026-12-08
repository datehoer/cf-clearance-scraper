# PR Review Fixes Design

## Goal

Resolve the three current PR #12 review threads without broadening the public
API or weakening queue deadlines:

1. preserve the documented HTTP 504 contract when all browser-timeout attempts
   fail before the request deadline;
2. stop the initial queue-wait timeout from cancelling jobs that have already
   started and are waiting for a retry;
3. make the advertised `turnstile-min` load-test mode send its required site
   key.

## Verified root causes

### Browser timeout classification

`browserTask` creates a classified `BROWSER_TIMEOUT` error with HTTP 504 and
`retryable: true`. BullMQ retries it correctly, but after the final attempt it
stores only `error.message` as `failedReason`. `Job.waitUntilFinished()` creates
a new `Error(failedReason)`, so the producer receives the exact string
`BROWSER_TIMEOUT` without the original custom properties. The producer maps
every pre-deadline rejection to an internal 500.

### Queue-wait timeout versus retry state

The queue-wait timer treats `waiting`, `prioritized`, and `delayed` as proof that
the job never started. BullMQ also uses those states after execution has begun,
including retry backoff and stalled recovery. Removing such a job permanently
cancels the remaining attempts. The `Job` returned by `queue.add()` is stale
across worker processes, so its attempt counters cannot establish whether a
remote worker has started it.

### Turnstile-min load payload

The load CLI accepts `LOAD_MODE=turnstile-min`, but neither reads a site-key
variable nor includes `siteKey` in the JSON body. The service accepts the base
schema, enqueues the work, and then the endpoint fails with `Missing siteKey
parameter`, so the mode cannot measure valid service capacity.

## Chosen design

### 1. Strict browser-timeout allowlist

Add `BROWSER_TIMEOUT` to the producer's internal public-error table as a safe
HTTP 504 retryable failure. When `waitUntilFinished()` rejects before the
absolute deadline, map only the exact BullMQ failure message
`BROWSER_TIMEOUT` to that public error. Continue mapping every unknown,
sensitive, or malformed failed reason to the current sanitized 500.

This is intentionally narrow. Passing arbitrary worker messages or status
fields through would make untrusted failure text part of the public API. A
versioned failure envelope could support more error types later, but it is
unnecessary for the one documented timeout contract in this review.

### 2. Fresh attempt metadata at the queue-wait boundary

Keep `delayed` in the removable-state set because abort and absolute-deadline
cleanup must still remove delayed jobs. At the initial queue-wait timer:

1. inspect the current state;
2. for a waiting-like state, fetch the job again with `queue.getJob(job.id)`;
3. re-read state from that fresh job and use its persisted `attemptsStarted`;
4. if the fresh job reports `attemptsStarted > 0`, do not return 429 and leave
   the request under `waitUntilFinished()` plus the absolute deadline;
5. only a job that still exists, is still waiting-like, and has never started
   may become `QUEUE_TIMEOUT`;
6. map a state or metadata read failure to `REDIS_UNAVAILABLE`; if the job
   disappeared, do not manufacture a queue-timeout response.

Using only the state is insufficient because retrying jobs may be `delayed` or
`waiting`. Registering a per-request `active` event listener is also rejected:
it adds lifecycle and missed-event races, while BullMQ already persists the
authoritative `attemptsStarted` counter.

### 3. Explicit load-test site key

Read `LOAD_SITE_KEY` in `loadCliConfig()`. Require a non-blank value when
`LOAD_MODE=turnstile-min`; other modes remain unchanged. Pass the validated
value into `createHttpRequest()` and include `siteKey` only for
`turnstile-min`, so source-mode request bodies retain their exact existing
shape. Document the conditional variable in the rollout runbook.

Disabling `turnstile-min` was considered but rejected because the mode is
already supported by the service and intentionally advertised by the load CLI.

## Error and race behavior

- Unknown BullMQ failures remain sanitized HTTP 500 responses.
- Browser timeouts remain retryable inside BullMQ and become HTTP 504 only after
  BullMQ exhausts attempts or the absolute deadline wins.
- A retry may cross the initial queue-wait timestamp, but it can never cross the
  absolute request deadline. At that deadline, delayed/waiting jobs are removed
  and active jobs receive the existing cancellation marker.
- A fresh metadata lookup failure is a Redis availability failure, not a false
  queue timeout.
- A missing job is left for the existing completion/deadline paths instead of
  being reported as a job that never started.
- `LOAD_SITE_KEY` is never logged or added to source-mode payloads.

## Tests

Add regressions that first fail on the current branch and then pass after each
minimal implementation:

1. exact `BROWSER_TIMEOUT` failed reason maps to 504, while an unknown failed
   reason remains a safe 500;
2. fresh `attemptsStarted=1` prevents queue timeout for both `delayed` and
   `waiting` retry windows and permits later success;
3. the same retry remains bounded by the absolute deadline;
4. a never-started waiting job still returns 429;
5. fresh job metadata lookup failure returns 503, while a missing job does not
   produce 429;
6. `turnstile-min` rejects missing `LOAD_SITE_KEY` before issuing requests and
   sends `{ url, mode, siteKey }` when configured;
7. source-mode request bodies remain exactly `{ url, mode }`.

Run the focused producer/load suites, the complete configured Jest suite,
syntax checks, and `git diff --check`. After push and green CI, reply to each
inline thread with its corresponding fix and test evidence, then resolve all
three threads.

## Scope

Expected code and test changes are limited to:

- `src/queue/jobProducer.js`
- `scripts/loadTest.js`
- `tests/jobProducer.test.js`
- `tests/loadTest.test.js`
- `docs/distributed-rollout-runbook.md`
- the implementation plan for this design

No Kubernetes manifests, Redis topology, public request schema, endpoint
implementation, or deployment state changes in this follow-up.
