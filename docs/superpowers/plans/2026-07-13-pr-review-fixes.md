# PR Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all three current PR #12 review threads while preserving safe error disclosure, retry semantics, and existing load-test request shapes.

**Architecture:** Keep the fixes at their actual boundaries. The producer will allowlist one BullMQ failure reason and use fresh persisted attempt metadata before applying the initial queue timeout; the load CLI will conditionally require and send a site key. Existing absolute deadlines, cleanup states, public request validation, and source-mode payloads remain unchanged.

**Tech Stack:** Node.js 20, BullMQ 5.79.3, Redis 6.2+, Jest 29, GitHub GraphQL via local `gh`

---

### Task 1: Preserve the browser-timeout HTTP contract

**Files:**
- Modify: `tests/jobProducer.test.js:565-585`
- Modify: `src/queue/jobProducer.js:5-28`
- Modify: `src/queue/jobProducer.js:285-291`

- [ ] **Step 1: Add the failing known-timeout regression**

Add this test beside the existing unknown BullMQ failure test:

~~~javascript
test('maps an exhausted BullMQ BROWSER_TIMEOUT to a retryable HTTP 504', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('BROWSER_TIMEOUT'))
    const error = await errorPromise

    expect(error).toMatchObject({
        code: 'BROWSER_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(error.message).toBe('The browser operation timed out')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})
~~~

Keep `maps a pre-deadline BullMQ failure to a safe code-less HTTP 500` unchanged so arbitrary failure text remains private.

- [ ] **Step 2: Run the new test and verify RED**

Run:

~~~bash
npm test -- --runInBand tests/jobProducer.test.js -t 'exhausted BullMQ BROWSER_TIMEOUT'
~~~

Expected: FAIL because the current producer returns `statusCode: 500` with no `code`.

- [ ] **Step 3: Implement the strict failure allowlist**

Add the public error definition:

~~~javascript
const PUBLIC_ERRORS = Object.freeze({
    BROWSER_TIMEOUT: ['The browser operation timed out', 504, true],
    QUEUE_FULL: ['The request queue is full', 429, true],
    QUEUE_TIMEOUT: ['The request waited too long to start', 429, true],
    REDIS_UNAVAILABLE: ['The distributed queue is temporarily unavailable', 503, true],
    REQUEST_TIMEOUT: ['The request deadline was exceeded', 504, true],
    REQUEST_ABORTED: ['The request was aborted by the client', 499, false],
    RESULT_UNAVAILABLE: ['The completed result is no longer available', 503, true],
})
~~~

Add a mapper that trusts only BullMQ's exact safe failed reason:

~~~javascript
function waitFailure(error) {
    if (error instanceof Error && error.message === 'BROWSER_TIMEOUT') {
        return publicError('BROWSER_TIMEOUT')
    }
    return internalFailure()
}
~~~

Use it only in the pre-deadline wait rejection branch:

~~~javascript
if (waitWinner.status === 'rejected') {
    if (clock.now() >= deadlineAt) {
        claimTerminal(publicError('REQUEST_TIMEOUT'))
        throw terminal.error
    }
    throw waitFailure(waitWinner.error)
}
~~~

- [ ] **Step 4: Verify known and unknown failure behavior GREEN**

Run:

~~~bash
npm test -- --runInBand tests/jobProducer.test.js -t 'BullMQ failure|BROWSER_TIMEOUT'
~~~

Expected: both the 504 allowlist test and sanitized 500 test PASS.

- [ ] **Step 5: Commit the isolated error-mapping fix**

Run:

~~~bash
git add src/queue/jobProducer.js tests/jobProducer.test.js
git diff --cached --check
git commit -m "fix: preserve browser timeout responses"
~~~

Expected: one commit containing only the producer and its tests.

### Task 2: Distinguish initial queue wait from retry wait

**Files:**
- Modify: `tests/jobProducer.test.js:34-79`
- Modify: `tests/jobProducer.test.js:285-387`
- Modify: `src/queue/jobProducer.js:103-189`

- [ ] **Step 1: Make the producer fixture mirror fresh BullMQ jobs**

Give the default job persisted attempt counters and make the default queue able to fetch it:

~~~javascript
const job = overrides.job || {
    id: 'request-1',
    attemptsMade: 0,
    attemptsStarted: 0,
    waitUntilFinished: jest.fn(() => waiting.promise),
    getState: jest.fn().mockResolvedValue('waiting'),
    remove: jest.fn().mockResolvedValue(undefined),
}
const queue = overrides.queue || {
    getWaitingCount: jest.fn().mockResolvedValue(0),
    add: jest.fn().mockResolvedValue(job),
    getJob: jest.fn().mockResolvedValue(job),
}
~~~

This is test infrastructure only; do not add test-only production methods.

- [ ] **Step 2: Add failing delayed and waiting retry regressions**

Add a parameterized test proving that fresh persisted metadata, not the stale `queue.add()` object, controls the decision:

~~~javascript
test.each(['delayed', 'waiting'])(
    'keeps an already-started %s retry after the initial queue timeout',
    async state => {
        const fixture = makeFixture()
        const freshJob = {
            ...fixture.job,
            attemptsMade: 1,
            attemptsStarted: 1,
            getState: jest.fn().mockResolvedValue(state),
        }
        fixture.job.getState.mockResolvedValue(state)
        fixture.queue.getJob.mockResolvedValue(freshJob)
        const submitted = track(fixture.submit({ mode: 'source' }))
        await flushPromises()

        await jest.advanceTimersByTimeAsync(110000)

        expect(submitted.state.settled).toBe(false)
        expect(fixture.queue.getJob).toHaveBeenCalledWith('request-1')
        expect(fixture.job.remove).not.toHaveBeenCalled()
        expect(fixture.redis.set).not.toHaveBeenCalled()

        fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
        const outcome = await submitted.completion
        expect(outcome).toMatchObject({
            status: 'fulfilled',
            value: { source: '<html>', code: 200 },
        })
        expect(jest.getTimerCount()).toBe(0)
    },
)
~~~

- [ ] **Step 3: Add failure, missing-job, and absolute-deadline regressions**

Add separate tests with these exact outcomes:

~~~javascript
test('maps a fresh retry metadata failure to REDIS_UNAVAILABLE', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('waiting')
    fixture.queue.getJob.mockRejectedValue(new Error('redis://user:secret@redis.internal'))
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    const outcome = await submitted.completion

    expect(outcome.value).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(outcome.value.message).not.toContain('secret')
})

test('does not manufacture QUEUE_TIMEOUT when the job disappears during inspection', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('waiting')
    fixture.queue.getJob.mockResolvedValue(null)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    expect(submitted.state.settled).toBe(false)

    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    await expect(submitted.completion).resolves.toMatchObject({
        status: 'fulfilled',
        value: { source: '<html>', code: 200 },
    })
})

test('keeps an already-started delayed retry bounded by the absolute deadline', async () => {
    const fixture = makeFixture()
    const freshJob = {
        ...fixture.job,
        attemptsMade: 1,
        attemptsStarted: 1,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    fixture.job.getState.mockResolvedValue('delayed')
    fixture.queue.getJob.mockResolvedValue(freshJob)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    expect(submitted.state.settled).toBe(false)

    await jest.advanceTimersByTimeAsync(65000)
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.value).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
    })
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})
~~~

Update the existing never-started waiting test to assert `queue.getJob('request-1')` is called and that the fresh job state is used before returning 429.

- [ ] **Step 4: Run the retry tests and verify RED**

Run:

~~~bash
npm test -- --runInBand tests/jobProducer.test.js -t 'already-started|fresh retry metadata|job disappears|still-waiting'
~~~

Expected failures:

- already-started delayed/waiting cases currently return `QUEUE_TIMEOUT`;
- metadata rejection currently becomes `QUEUE_TIMEOUT` instead of 503;
- missing job currently becomes `QUEUE_TIMEOUT`;
- the absolute-deadline test settles at 110 seconds instead of 175 seconds.

- [ ] **Step 5: Implement fresh queue-wait inspection**

Add a dedicated observed operation; keep the existing `inspectState()` for abort/deadline cleanup:

~~~javascript
function inspectQueueWait(targetJob) {
    return observeOperation(async () => {
        const state = await targetJob.getState()
        if (!WAITING_LIKE_STATES.has(state)) {
            return { state, attemptsStarted: 0, missing: false }
        }

        const currentJob = await queue.getJob(targetJob.id)
        if (currentJob === null || currentJob === undefined) {
            return { state: null, attemptsStarted: 0, missing: true }
        }

        const currentState = await currentJob.getState()
        return {
            state: currentState,
            attemptsStarted: Number(currentJob.attemptsStarted) || 0,
            missing: false,
        }
    })
}
~~~

Replace the queue-timer inspection with:

~~~javascript
const inspection = inspectQueueWait(job)
void inspection.then(outcome => {
    if (closed || terminal !== null || waitSettled) return
    if (outcome.status === 'rejected') {
        claimTerminal(publicError('REDIS_UNAVAILABLE'))
        return
    }

    const { state, attemptsStarted, missing } = outcome.value
    if (missing || attemptsStarted > 0) return
    if (WAITING_LIKE_STATES.has(state)) {
        claimTerminal(publicError('QUEUE_TIMEOUT'), state)
    }
}).catch(() => {})
~~~

Do not remove `delayed` from `WAITING_LIKE_STATES` because abort and absolute-deadline cleanup still need to remove delayed jobs.

- [ ] **Step 6: Verify queue-wait and cleanup behavior GREEN**

Run:

~~~bash
npm test -- --runInBand tests/jobProducer.test.js
~~~

Expected: the complete producer suite passes with zero pending timers or unhandled rejections.

- [ ] **Step 7: Commit the retry-aware queue-timeout fix**

Run:

~~~bash
git add src/queue/jobProducer.js tests/jobProducer.test.js
git diff --cached --check
git commit -m "fix: preserve queued job retries"
~~~

Expected: one commit containing only the producer retry logic and tests.

### Task 3: Make turnstile-min load requests valid

**Files:**
- Modify: `tests/loadTest.test.js:148-217`
- Modify: `scripts/loadTest.js:181-240`
- Modify: `docs/distributed-rollout-runbook.md:414-440`

- [ ] **Step 1: Add failing conditional configuration tests**

Add these assertions to the CLI configuration test:

~~~javascript
expect(() => loadCliConfig({
    LOAD_ENDPOINT: 'https://service.test/run',
    LOAD_TARGET_URL: 'https://example.test',
    LOAD_MODE: 'turnstile-min',
})).toThrow('LOAD_SITE_KEY')

expect(() => loadCliConfig({
    LOAD_ENDPOINT: 'https://service.test/run',
    LOAD_TARGET_URL: 'https://example.test',
    LOAD_MODE: 'turnstile-min',
    LOAD_SITE_KEY: '   ',
})).toThrow('LOAD_SITE_KEY')

expect(loadCliConfig({
    LOAD_ENDPOINT: 'https://service.test/run',
    LOAD_TARGET_URL: 'https://example.test',
    LOAD_MODE: 'turnstile-min',
    LOAD_SITE_KEY: 'site-key-123',
})).toMatchObject({
    mode: 'turnstile-min',
    siteKey: 'site-key-123',
})
~~~

Update the existing source-mode expected configuration with `siteKey: null`.

- [ ] **Step 2: Add failing exact-payload tests**

Keep the existing source-mode request assertion exact. Add:

~~~javascript
test('CLI turnstile-min request includes the configured site key', async () => {
    const response = { status: 200, arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(0)) }
    const fetchImpl = jest.fn().mockResolvedValue(response)
    const signal = new AbortController().signal
    const request = createHttpRequest({
        endpoint: 'https://service.test/cf-clearance-scraper',
        targetUrl: 'https://target.test/',
        mode: 'turnstile-min',
        siteKey: 'site-key-123',
        clientKey: null,
        requestTimeoutMs: 200000,
        timeoutSignal: () => signal,
        fetchImpl,
    })

    await request()

    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
        url: 'https://target.test/',
        mode: 'turnstile-min',
        siteKey: 'site-key-123',
    })
})
~~~

- [ ] **Step 3: Run the load tests and verify RED**

Run:

~~~bash
npm test -- --runInBand tests/loadTest.test.js -t 'documented CLI environment|turnstile-min request|documented body'
~~~

Expected: missing site key does not throw, configured site key is absent from config, and the turnstile-min request body omits `siteKey`.

- [ ] **Step 4: Implement conditional site-key handling**

Add a small text validator:

~~~javascript
function requiredEnvironmentText(value, name, mode) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(name + ' is required when LOAD_MODE=' + mode)
    }
    return value
}
~~~

Resolve the value after validating the mode:

~~~javascript
const siteKey = mode === 'turnstile-min'
    ? requiredEnvironmentText(env.LOAD_SITE_KEY, 'LOAD_SITE_KEY', mode)
    : null
~~~

Return `siteKey` from `loadCliConfig()`. Accept it in `createHttpRequest()` and build the request body without changing source mode:

~~~javascript
const body = { url: targetUrl, mode }
if (mode === 'turnstile-min') body.siteKey = siteKey

const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: timeoutSignal(requestTimeoutMs),
})
~~~

- [ ] **Step 5: Document the conditional load variable**

After the production load command in `docs/distributed-rollout-runbook.md`, add:

~~~markdown
The rollout gate uses `LOAD_MODE=source` and does not need a site key. For a
`turnstile-min` capacity run, set `LOAD_SITE_KEY` to the target site's key; the
CLI rejects that mode before sending requests when the value is missing or
blank.
~~~

- [ ] **Step 6: Verify load behavior and documentation GREEN**

Run:

~~~bash
npm test -- --runInBand tests/loadTest.test.js tests/dockerfile.test.js
~~~

Expected: load and documentation suites pass; the source payload assertion remains exactly `{ url, mode }`.

- [ ] **Step 7: Commit the load-harness fix**

Run:

~~~bash
git add scripts/loadTest.js tests/loadTest.test.js docs/distributed-rollout-runbook.md
git diff --cached --check
git commit -m "fix: support turnstile load testing"
~~~

Expected: one commit containing only the load CLI, its tests, and runbook.

### Task 4: Review, publish, and close the GitHub threads

**Files:**
- Verify: `src/queue/jobProducer.js`
- Verify: `scripts/loadTest.js`
- Verify: `tests/jobProducer.test.js`
- Verify: `tests/loadTest.test.js`
- Verify: `docs/distributed-rollout-runbook.md`
- Verify: `docs/superpowers/specs/2026-07-13-pr-review-fixes-design.md`
- Verify: `docs/superpowers/plans/2026-07-13-pr-review-fixes.md`

- [ ] **Step 1: Run focused and complete verification**

Run:

~~~bash
npm test -- --runInBand tests/jobProducer.test.js tests/loadTest.test.js
npm test
node --check src/queue/jobProducer.js
node --check scripts/loadTest.js
git diff --check origin/codex/distributed-k8s...HEAD
git status --short --branch
~~~

Expected:

- focused and complete Jest suites have zero failures and no open-handle warning;
- both JavaScript syntax checks exit zero;
- diff check has no output;
- only the intentional commits plus the pre-existing untracked `.learnings/` are present.

- [ ] **Step 2: Perform spec and code-quality review**

Review each task against `docs/superpowers/specs/2026-07-13-pr-review-fixes-design.md`, then review the combined diff for:

- arbitrary worker failure disclosure;
- stale BullMQ attempt metadata;
- queue-timer/deadline races;
- missing-job and Redis-failure behavior;
- source-mode payload drift;
- secret logging;
- unhandled rejections and timer cleanup.

Expected: no unresolved Critical, Important, or Minor findings before publication.

- [ ] **Step 3: Confirm the remote branch has not moved**

Run:

~~~bash
git fetch origin codex/distributed-k8s
git rev-list --left-right --count origin/codex/distributed-k8s...HEAD
gh auth status
gh pr view 12 --json url,headRefOid,state,isDraft,mergeStateStatus,statusCheckRollup
~~~

Expected: remote-ahead count is `0`, the PR is open, and local commits are a fast-forward of the current PR head.

- [ ] **Step 4: Push the existing branch and watch CI**

Run:

~~~bash
git push origin codex/distributed-k8s
gh pr checks 12 --watch --interval 10
~~~

Expected: local HEAD equals the PR head and `Run Test / build (20.x)` completes successfully.

- [ ] **Step 5: Re-fetch thread-aware state before writing**

Run the bundled GitHub review-thread fetcher from the linked worktree:

~~~bash
python3 /home/jobright/.codex/plugins/cache/openai-curated-remote/github/0.1.8-2841cf9749ae/skills/gh-address-comments/scripts/fetch_comments.py
~~~

Expected: these three threads still exist and are unresolved:

- `PRRT_kwDOTRFoN86P3Jbx` — browser timeout 504;
- `PRRT_kwDOTRFoN86P3Jb0` — turnstile-min site key;
- `PRRT_kwDOTRFoN86QDnro` — retrying delayed jobs.

If a thread is already resolved or outdated, do not write a duplicate reply; report its current state.

- [ ] **Step 6: Reply in each inline thread**

Use `addPullRequestReviewThreadReply` with the final commit SHA and verified test
result. Do not post a top-level PR comment.

1. browser timeout: exact `BROWSER_TIMEOUT` is allowlisted to retryable 504; unknown reasons remain sanitized 500;
2. load harness: `LOAD_SITE_KEY` is required only for `turnstile-min` and source payloads are unchanged;
3. retry semantics: fresh `attemptsStarted` prevents initial queue timeout after execution, while the absolute deadline still cleans up.

Run these exact commands after the latest thread-state check:

~~~bash
HEAD_SHA=$(git rev-parse --short=12 HEAD)
REPLY_QUERY='mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $threadId,
    body: $body
  }) {
    comment { id url }
  }
}'

gh api graphql \
  -f query="$REPLY_QUERY" \
  -F threadId=PRRT_kwDOTRFoN86P3Jbx \
  -f body="Fixed in $HEAD_SHA: the producer now allowlists only the exact BROWSER_TIMEOUT failed reason as retryable HTTP 504; unknown BullMQ failures remain sanitized HTTP 500. Focused/full tests and PR CI pass."

gh api graphql \
  -f query="$REPLY_QUERY" \
  -F threadId=PRRT_kwDOTRFoN86P3Jb0 \
  -f body="Fixed in $HEAD_SHA: LOAD_SITE_KEY is required for turnstile-min and included only in that load payload; source payloads remain unchanged. Focused/full tests and PR CI pass."

gh api graphql \
  -f query="$REPLY_QUERY" \
  -F threadId=PRRT_kwDOTRFoN86QDnro \
  -f body="Fixed in $HEAD_SHA: queue-wait inspection now reads fresh attemptsStarted metadata, so jobs that already executed keep their retries while the absolute deadline still performs cleanup. Focused/full tests and PR CI pass."
~~~

- [ ] **Step 7: Resolve and verify all three threads**

After all three replies succeed, resolve the exact target threads:

~~~bash
RESOLVE_QUERY='mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}'

for thread_id in \
  PRRT_kwDOTRFoN86P3Jbx \
  PRRT_kwDOTRFoN86P3Jb0 \
  PRRT_kwDOTRFoN86QDnro
do
  gh api graphql \
    -f query="$RESOLVE_QUERY" \
    -F threadId="$thread_id"
done
~~~

Re-run the thread fetcher and `gh pr view`. Expected final state:

- all three target threads have `isResolved: true`;
- no new unresolved actionable thread is present on the latest head;
- CI is successful and `mergeStateStatus` is `CLEAN`;
- the linked worktree is preserved for later PR feedback.
