# Final Review Drain and Deadline Fixes Plan

**Goal:** Resolve the delayed PR #12 review findings without weakening the
absolute request deadline, exposing arbitrary Worker failures, preventing
already accepted HTTP requests from completing during graceful shutdown, or
collapsing parser-owned client errors into HTTP 500 responses, while keeping
release dispatch inputs out of executable shell source.

**Architecture:** Keep each fix at its existing boundary. Lifecycle will
stop HTTP admission first but leave the local Worker available until tracked
requests drain, then permanently pause and close the runtime. The producer will
extend its exact BullMQ failed-reason allowlist with the Worker deadline message
that BullMQ actually persists; unknown failed reasons remain sanitized 500s.
The release workflow will pass dispatch inputs through quoted environment
variables and gate normal builds separately from exact-tag image promotion.
The route-local parser error handler will preserve only body-parser 4xx statuses
with canonical public messages while all non-parser/internal errors retain the
generic 500 boundary.

**Tech stack:** Node.js 20, BullMQ 5.79.3, Jest 29, local `gh`.

---

## Task 1: Preserve Worker deadline failures at the HTTP boundary

**Files:**

- Modify `tests/jobProducer.test.js`
- Modify `src/queue/jobProducer.js`

1. Add a regression where `job.waitUntilFinished()` rejects with the exact
   persisted Worker message `Request deadline exceeded` while the producer's
   injected clock is still before `deadlineAt`.
2. Require the public result to remain `REQUEST_TIMEOUT`, HTTP 504, and
   `retryable: true`, with the existing sanitized public message.
3. Add a near-miss/unknown failure case so casing or arbitrary Worker text still
   maps to the code-less sanitized 500 response.
4. Run the new tests before production edits and confirm the known deadline case
   fails while the unknown guard already passes.
5. Add only the exact Worker message to `WAIT_FAILURE_CODES`; do not pass through
   Worker properties or arbitrary failed reasons.
6. Run the focused producer suite and syntax/diff checks.

## Task 2: Let accepted queued requests drain before permanent Worker pause

**Files:**

- Modify `tests/lifecycle.test.js`
- Modify `src/module/lifecycle.js`
- Modify `docs/superpowers/specs/2026-07-10-distributed-cf-clearance-scraper-design.md`

1. Add a deferred drain regression that starts shutdown with a tracked request
   still pending. Assert health starts draining and HTTP server close is
   initiated, while `runtime.pause()` is not called until the request drain
   resolves.
2. Confirm the regression fails on the current implementation because
   `runtime.pause()` runs before server close and `waitForInflight()`.
3. Start the observed server-close operation immediately after readiness enters
   draining, wait for tracked requests, then call `runtime.pause()`, await the
   already observed server close, and finally call `runtime.close()`.
4. Preserve the single total grace deadline and the existing behavior that every
   remaining cleanup step is initiated after an earlier failure or timeout.
5. Update lifecycle order assertions, including async server resolution,
   non-settling close/resolver, signal idempotency, and late rejection cases.
6. Update the authoritative shutdown design so documentation matches the new
   admission-stop, request-drain, Worker-pause sequence.
7. Run lifecycle and app startup/signal suites plus syntax/diff checks.

## Task 3: Harden release workflow inputs and source refs

**Files:**

- Modify `tests/releaseWorkflow.test.js`
- Modify `.github/workflows/github-actions-release.yml`

1. Add tests requiring the dispatch tag to enter shell scripts only through a
   quoted environment variable; no `run:` block may directly interpolate the
   GitHub expression.
2. Execute the extracted ref-validation script for normal main/master builds,
   normal tag/feature dispatches, and tag-based promotion. Require normal builds
   from tags to fail before checkout/build while exact promotion refs remain
   handled by the promotion validation step.
3. Confirm the new tests fail on direct tag interpolation and the current
   tag-permissive branch condition.
4. Define job-level environment variables for dispatch inputs, quote them in
   every shell step, and use the built-in `$GITHUB_REF` inside Bash.
5. Permit main/master only for normal builds. Permit the promotion path only
   after its existing exact component-tag and digest validation succeeds.
6. Stub AWS locally to execute recorded/source and release/source digest
   mismatch paths without contacting ECR.
7. Run workflow tests, parse the YAML, execute malicious-tag/ref probes, and run
   syntax/diff checks.

## Task 4: Preserve result-persistence Redis failures as retryable 503s

**Files:**

- Modify `tests/resultStore.test.js`
- Modify `tests/jobWorker.test.js`
- Modify `tests/jobProducer.test.js`
- Modify `src/queue/resultStore.js`
- Modify `src/queue/jobProducer.js`

1. Add a result-store regression requiring a rejected Redis `SET` to become a
   safe `REDIS_UNAVAILABLE` error with HTTP 503 and `retryable: true`, without
   retaining the Redis URL, credentials, or original error as a cause.
2. Keep codec/serialization failures outside that Redis classification so
   permanent failures such as `RESULT_TOO_LARGE` remain non-retryable.
3. Add a Worker regression requiring the classified persistence error to remain
   an ordinary retryable error rather than a BullMQ `UnrecoverableError`.
4. Add producer regressions requiring BullMQ's exact persisted
   `REDIS_UNAVAILABLE` failed reason to map to the documented public 503 while a
   near-miss reason remains the sanitized code-less 500.
5. Run the new tests before production edits and confirm the missing Redis
   normalization and producer mapping fail while permanent-error and near-miss
   guards already pass.
6. Classify only the Redis write inside `resultStore.put` and extend only the
   producer's exact failed-reason allowlist; never expose arbitrary Worker text.
7. Run focused result-store, Worker, and producer suites plus syntax/diff checks.

## Task 5: Preserve body-parser client-error status codes

**Files:**

- Modify `tests/app.test.js`
- Modify `src/app.js`

1. Add real HTTP regressions for a JSON entity above body-parser's default
   100 KiB limit and for an unsupported JSON charset.
2. Require canonical, non-reflective JSON responses with the parser's 413/415
   status, no producer admission, completed request tracking, and client-error
   metrics rather than a generic 500.
3. Confirm both regressions fail before production edits because the final error
   middleware currently emits 500.
4. In the route-local parser error handler, accept only integer 4xx values from
   `error.status` or `error.statusCode`, use Node's canonical status text, and
   keep aborted requests and non-4xx errors on their existing paths.
5. Run focused application/validation suites with strict rejection handling,
   syntax checks, and diff checks.

## Task 6: Integrated verification and PR follow-through

1. Request separate spec and code-quality reviews of all changes. Address every
   Critical or Important finding and rerun focused tests after any correction.
2. Load `.env` if present and run the complete default Jest suite with strict
   unhandled-rejection behavior and open-handle detection.
3. Run JavaScript syntax checks and `git diff --check` from the prior pushed PR
   head through the new head.
4. Push the existing `codex/distributed-k8s` branch, update PR validation counts,
   and wait for exact-head GitHub Actions success.
5. Reply only in unresolved review threads with concrete commits and evidence;
   address review-body feedback in a concise PR comment when no thread exists.
6. Re-fetch thread-aware state and observe for a delayed automated review before
   reporting completion.
