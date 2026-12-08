# Browser Operation Failure Boundaries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep all initial navigations under `BROWSER_TIMEOUT_MS` and make a browser connection lost during an active endpoint attempt retryable without exposing unknown Worker failures.

**Architecture:** Pass the injected browser timeout to each endpoint's initial `page.goto`, leaving the two best-effort five-second `waitForNavigation` calls unchanged. In `JobExecutor`, preserve already-classified errors first, then classify an otherwise-unknown endpoint error as `BROWSER_NOT_READY` only when a browser was successfully acquired and either that captured handle reports `connected === false` or BrowserManager reports `isReady() === false`.

**Tech Stack:** Node.js CommonJS, rebrowser-puppeteer-core 23.3.1 through puppeteer-real-browser, Jest 29, BullMQ 5.79.3.

---

### Task 1: Apply the configured timeout to every initial navigation

**Files:**
- Modify: `tests/endpointInjection.test.js`
- Modify: `src/endpoints/getSource.js`
- Modify: `src/endpoints/solveTurnstile.min.js`
- Modify: `src/endpoints/solveTurnstile.max.js`
- Modify: `src/endpoints/wafSession.js`

- [ ] **Step 1: Write failing navigation contract tests**

Update the four existing successful endpoint tests to use a local, distinctive `timeoutMs` and require this exact call:

```js
expect(page.goto).toHaveBeenCalledWith(url, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
})
```

Add this table-driven behavioral regression after the existing endpoint success tests, using the existing `browserWith`, `eventPage`, `settle`, and `deferred` helpers:

```js
test.each([
    ['source', getSource, { url: 'https://example.test' }, {
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
    ['turnstile-min', solveTurnstileMin, {
        url: 'https://turnstile.example',
        siteKey: 'test-site-key',
    }, {
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
    ['turnstile-max', solveTurnstileMax, { url: 'https://turnstile.example' }, {
        evaluateOnNewDocument: jest.fn().mockResolvedValue(),
    }],
    ['waf-session', wafSession, { url: 'https://waf.example' }, {
        evaluate: jest.fn().mockResolvedValue('en-US'),
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
])('%s navigation remains governed by the browser lifecycle timeout', async (
    _label,
    endpoint,
    data,
    pageMethods,
) => {
    jest.useFakeTimers()
    const navigationError = new Error('Puppeteer navigation timeout')
    const page = eventPage(pageMethods)
    page.goto = jest.fn((_url, options) => new Promise((_, reject) => {
        setTimeout(() => reject(navigationError), options.timeout ?? 30)
    }))
    const { browser } = browserWith(page)
    let outcome

    try {
        outcome = settle(endpoint(data, { browser, timeoutMs: 60 }))
        let result
        void outcome.then(value => { result = value })

        await jest.advanceTimersByTimeAsync(30)
        expect(result).toBeUndefined()

        await jest.advanceTimersByTimeAsync(30)
        expect(result).toMatchObject({
            status: 'rejected',
            reason: expect.objectContaining({
                code: 'BROWSER_TIMEOUT',
                statusCode: 504,
                retryable: true,
            }),
        })
    } finally {
        if (outcome) await outcome
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})
```

- [ ] **Step 2: Run the endpoint suite and verify RED**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/endpointInjection.test.js --runInBand --silent --no-verbose
```

Expected: the four exact `goto` assertions show no `timeout` property, and all four behavioral rows reject at the scaled Puppeteer default before 60 ms.

- [ ] **Step 3: Pass `timeoutMs` to the four initial navigations**

Change only the four `page.goto` option objects:

```js
page.goto(url, {
  waitUntil: 'domcontentloaded',
  timeout: timeoutMs,
})
```

Do not change either caught `waitForNavigation({waitUntil: 'load', timeout: 5000})` call.

- [ ] **Step 4: Run the endpoint suite and verify GREEN**

Run the command from Step 2.

Expected: all endpoint injection tests pass, including four new lifecycle-timeout rows.

- [ ] **Step 5: Commit the navigation fix**

```bash
git add tests/endpointInjection.test.js src/endpoints/getSource.js src/endpoints/solveTurnstile.min.js src/endpoints/solveTurnstile.max.js src/endpoints/wafSession.js
git commit -m "fix: apply browser timeout to navigation"
```

### Task 2: Retry an active attempt whose browser connection is lost

**Files:**
- Modify: `tests/jobExecutor.test.js`
- Modify: `src/module/jobExecutor.js`

- [ ] **Step 1: Write failing disconnect classification tests**

Add two tests using real `createJobExecutor` behavior and only fake the injected dependencies:

```js
test('classifies a disconnected captured browser after the manager reconnects', async () => {
    const endpointFailure = new Error('Protocol error (Page.navigate): Target closed')
    const oldBrowser = { connected: true }
    const newBrowser = { connected: true }
    let currentBrowser = oldBrowser
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async () => {
        oldBrowser.connected = false
        currentBrowser = newBrowser
        throw endpointFailure
    })
    const browserManager = {
        getBrowser: jest.fn(() => oldBrowser),
        isReady: jest.fn(() => currentBrowser !== null),
    }
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute({
        mode: 'source',
        url: 'https://example.com',
    }))

    expect(error).toMatchObject({
        message: 'Browser is not ready',
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause: endpointFailure,
    })
    expect(browserManager.isReady()).toBe(true)
})

test('classifies an unavailable manager when a browser handle has no connection flag', async () => {
    const endpointFailure = new Error('Protocol error: Connection closed.')
    const browser = {}
    let ready = true
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async () => {
        ready = false
        throw endpointFailure
    })
    const browserManager = {
        getBrowser: jest.fn(() => browser),
        isReady: jest.fn(() => ready),
    }
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute({
        mode: 'source',
        url: 'https://example.com',
    }))

    expect(error).toMatchObject({
        message: 'Browser is not ready',
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause: endpointFailure,
    })
})

test('keeps a target-close error unknown while the browser remains available', async () => {
    const endpointFailure = new Error('Protocol error (Page.navigate): Target closed')
    const browser = { connected: true }
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(endpointFailure)
    const browserManager = {
        getBrowser: jest.fn(() => browser),
        isReady: jest.fn(() => true),
    }
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute({ mode: 'source' }))

    expect(error).toMatchObject({
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: endpointFailure,
    })
})

test('preserves a classified failure when its browser also disconnects', async () => {
    const classifiedError = Object.assign(new Error('BROWSER_TIMEOUT'), {
        code: 'BROWSER_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    const browser = { connected: true }
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async () => {
        browser.connected = false
        throw classifiedError
    })
    const executor = createJobExecutor({
        browserManager: {
            getBrowser: jest.fn(() => browser),
            isReady: jest.fn(() => false),
        },
        browserTimeoutMs: 60000,
        endpoints,
    })

    await expect(executor.execute({ mode: 'source' })).rejects.toBe(classifiedError)
})

test('does not classify a browser acquisition failure as a mid-operation disconnect', async () => {
    const acquisitionFailure = new Error('browser manager invariant failed')
    const endpoints = createEndpoints()
    const executor = createJobExecutor({
        browserManager: {
            getBrowser: jest.fn(() => { throw acquisitionFailure }),
            isReady: jest.fn(() => false),
        },
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute({ mode: 'source' }))

    expect(error).toMatchObject({
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: acquisitionFailure,
    })
})
```

Together these tests prove the reconnect race and manager fallback while protecting three boundaries: an individual page/session close stays 500, an already-classified error keeps its semantics, and an acquisition failure is not mistaken for a mid-operation disconnect.

- [ ] **Step 2: Run the executor suite and verify RED**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobExecutor.test.js --runInBand --silent --no-verbose
```

Expected: the first two new tests receive `JOB_EXECUTION_FAILED`, status 500, and `retryable: false`; the three guard tests already pass and protect the classification boundary.

- [ ] **Step 3: Add a strict browser-unavailable predicate and classified error**

Add these helpers near the existing error constructors:

```js
function browserNotReadyError(cause) {
    return serviceError('Browser is not ready', {
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause,
    })
}

function browserBecameUnavailable(browserManager, browser) {
    try {
        if (browser?.connected === false) return true
    } catch (_error) {}

    try {
        return typeof browserManager.isReady === 'function'
            && browserManager.isReady() === false
    } catch (_error) {
        return false
    }
}
```

Track whether `getBrowser()` completed, and apply the new classification only after the existing classified/known-error gates:

```js
let browser
let browserAcquired = false

try {
    browser = browserManager.getBrowser()
    browserAcquired = true
    const result = await endpoints[dispatch.endpoint](jobData, {
        browser,
        signal,
        timeoutMs: browserTimeoutMs,
    })
    return dispatch.formatResult(result)
} catch (error) {
    if (isClassifiedError(error)) throw error
    const knownError = normalizeKnownError(error)
    if (knownError) throw knownError
    if (browserAcquired && browserBecameUnavailable(browserManager, browser)) {
        throw browserNotReadyError(error)
    }
    throw unknownExecutionError(error)
}
```

This ordering preserves classified timeout/abort errors and never reclassifies an acquisition failure that did not return a browser.

- [ ] **Step 4: Run executor, worker, and producer suites and verify GREEN**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobExecutor.test.js tests/jobWorker.test.js tests/jobProducer.test.js --runInBand --silent --no-verbose
```

Expected: all five new executor rows pass, unknown errors remain 500, Worker retains retryable failures, and producer maps the final exact failed reason to 503.

- [ ] **Step 5: Commit the disconnect fix**

```bash
git add tests/jobExecutor.test.js src/module/jobExecutor.js
git commit -m "fix: retry mid-operation browser disconnects"
```

### Task 3: Verify and publish the review fixes

**Files:**
- Verify all files changed by Tasks 1 and 2
- Update: PR #12 body and the two exact review threads after push

- [ ] **Step 1: Run full local verification**

Load `.env` if it exists, then run:

```bash
npm test -- --runInBand --silent --no-verbose
node --check src/endpoints/getSource.js
node --check src/endpoints/solveTurnstile.min.js
node --check src/endpoints/solveTurnstile.max.js
node --check src/endpoints/wafSession.js
node --check src/module/jobExecutor.js
node --check tests/endpointInjection.test.js
node --check tests/jobExecutor.test.js
git diff --check
```

Expected: 26 suites pass, two Redis-dependent suites remain skipped, 407 tests pass, six tests skip, syntax checks pass, and `git diff --check` is clean.

- [ ] **Step 2: Request independent code review**

Review both task commits against this plan. Fix every Critical or Important finding, rerun the affected focused suites, and repeat review until clear.

- [ ] **Step 3: Push and wait for GitHub Actions**

```bash
git push origin codex/distributed-k8s
gh pr checks 12 --repo jobright-ai/cf-clearance-scraper --watch --interval 15
```

Expected: `build (20.x)` completes successfully on the exact local head.

- [ ] **Step 4: Reply to and resolve the two review threads**

Reply in `PRRT_kwDOTRFoN86QR5zc` with the disconnect classification and regression evidence. Reply in `PRRT_kwDOTRFoN86QR5ze` with the four-navigation timeout and regression evidence. Resolve only after CI succeeds.

- [ ] **Step 5: Fetch a final thread-aware snapshot**

Use the bundled `fetch_comments.py` workflow plus a direct GraphQL summary. Confirm the PR head matches local `HEAD`, all checks are successful, merge state is clean, and unresolved thread count is zero.
