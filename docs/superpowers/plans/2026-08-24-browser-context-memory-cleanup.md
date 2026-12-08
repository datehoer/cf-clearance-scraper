# Browser Context Memory Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cancel timed-out source operations and deterministically detach and close every request-owned Puppeteer Page while preserving the existing HTTP and BrowserContext deadline contracts.

**Architecture:** `withBrowserContext()` will publish its existing timeout/abort decision through a request-scoped AbortSignal passed to endpoint operations. `getSource()` will use that signal to settle its response wait, remove named listeners synchronously, and explicitly close its Page before centralized BrowserContext cleanup. Existing background context cleanup and public error mappings remain unchanged.

**Tech Stack:** Node.js 20, CommonJS, Puppeteer-compatible Page/BrowserContext APIs, Jest 29 fake timers.

---

### Task 1: Notify endpoint operations when browser work is terminal

**Files:**
- Modify: `src/module/browserTask.js`
- Test: `tests/browserTask.test.js`

- [ ] **Step 1: Add failing timeout and caller-abort signal tests**

Add these tests after the existing timeout and abort coverage:

```js
test('aborts the operation lifecycle signal when the browser deadline wins', async () => {
    jest.useFakeTimers()
    const context = { close: jest.fn().mockResolvedValue() }
    const operation = deferred()
    let operationSignal
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 25,
    }, (_context, lifecycle) => {
        operationSignal = lifecycle.signal
        return operation.promise
    }))

    try {
        await jest.advanceTimersByTimeAsync(0)
        expect(operationSignal.aborted).toBe(false)

        await jest.advanceTimersByTimeAsync(25)

        expect(operationSignal.aborted).toBe(true)
        expect(operationSignal.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(tracked.result.reason).toBe(operationSignal.reason)
    } finally {
        operation.resolve()
        await jest.advanceTimersByTimeAsync(0)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('aborts the operation lifecycle signal when the caller aborts', async () => {
    const context = { close: jest.fn().mockResolvedValue() }
    const operation = deferred()
    const controller = new AbortController()
    let operationSignal
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        signal: controller.signal,
        timeoutMs: 1000,
    }, (_context, lifecycle) => {
        operationSignal = lifecycle.signal
        return operation.promise
    }))

    await Promise.resolve()
    controller.abort()
    await tracked.promise

    expect(operationSignal.aborted).toBe(true)
    expect(operationSignal.reason).toMatchObject({
        code: 'REQUEST_ABORTED',
        statusCode: 499,
        retryable: false,
    })
    expect(tracked.result.reason).toBe(operationSignal.reason)
    operation.resolve()
})
```

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserTask.test.js --runInBand
```

Expected: both new tests fail because `lifecycle` is `undefined` and endpoint operations receive only the BrowserContext.

- [ ] **Step 3: Add an internal lifecycle AbortController**

In `createLifecycleControl()`, create a controller beside `outcome`, abort it in the existing single-settlement `stop()` function, and expose its signal:

```js
const controller = new AbortController()
const outcome = new Promise(resolve => {
    resolveControl = resolve
})
const stop = nextError => {
    if (error) return error
    error = nextError
    controller.abort(error)
    resolveControl({ status: 'rejected', reason: error })
    return error
}
```

Add this property to the returned control object:

```js
get signal() {
    return controller.signal
},
```

Pass the signal without breaking existing one-argument callbacks:

```js
callAsOutcome(() => operation(context, { signal: control.signal })),
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run the same focused Jest command. Expected: all `tests/browserTask.test.js` tests pass with no unhandled rejection or leaked timer warning.

- [ ] **Step 5: Commit the lifecycle notification**

```bash
git add src/module/browserTask.js tests/browserTask.test.js
git commit -m "fix: signal terminal browser operations"
```

### Task 2: Add idempotent Page cleanup

**Files:**
- Modify: `src/module/browserTask.js`
- Test: `tests/browserTask.test.js`

- [ ] **Step 1: Add failing Page cleanup tests**

Import `safeClosePage` and add:

```js
test('closes a page only once', async () => {
    const page = { close: jest.fn().mockResolvedValue() }

    await safeClosePage(page)
    await safeClosePage(page)

    expect(page.close).toHaveBeenCalledTimes(1)
})

test('suppresses an already-closed page target error', async () => {
    const page = {
        close: jest.fn().mockRejectedValue(
            new Error('Protocol error (Target.closeTarget): No target with given id found'),
        ),
    }

    await expect(safeClosePage(page)).resolves.toBeUndefined()
})

test('attaches a page cleanup failure to the primary error', async () => {
    const primaryError = new Error('navigation failed')
    const cleanupError = new Error('browser transport failed')
    const page = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(safeClosePage(page, primaryError)).resolves.toBeUndefined()

    expect(primaryError.cleanupError).toBe(cleanupError)
})

test('returns an unrelated page cleanup failure without a primary error', async () => {
    const cleanupError = new Error('browser transport failed')
    const page = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(safeClosePage(page)).rejects.toBe(cleanupError)
})
```

- [ ] **Step 2: Run the focused test and verify RED**

Run the browserTask focused Jest command. Expected: import/test failure because `safeClosePage` is not exported.

- [ ] **Step 3: Implement minimal Page cleanup**

Add a Page WeakSet and helper beside the existing context helper:

```js
const closedContexts = new WeakSet()
const closedPages = new WeakSet()

async function safeClosePage(page, primaryError) {
    if (!page || closedPages.has(page)) return
    closedPages.add(page)
    try {
        await page.close()
    } catch (error) {
        const message = String(error?.message)
        if (
            message.includes('Target.closeTarget')
            || message.includes('Target page, context or browser has been closed')
        ) return
        if (primaryError) {
            attachCleanupError(primaryError, error)
            return
        }
        throw error
    }
}
```

Export `safeClosePage` with the existing browserTask exports.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run the browserTask focused Jest command. Expected: all tests pass.

- [ ] **Step 5: Commit Page cleanup**

```bash
git add src/module/browserTask.js tests/browserTask.test.js
git commit -m "fix: close request-owned browser pages"
```

### Task 3: Make `getSource` release listeners and Page state

**Files:**
- Modify: `src/endpoints/getSource.js`
- Test: `tests/endpointInjection.test.js`

- [ ] **Step 1: Add Page close support to endpoint test Pages**

Change the test helper to give every fake Page a real close mock unless the test overrides it:

```js
function eventPage(methods = {}) {
    return Object.assign(new EventEmitter(), {
        close: jest.fn().mockResolvedValue(),
    }, methods)
}
```

- [ ] **Step 2: Rewrite the successful source expectation as a failing ownership regression**

Remove the fake intercepted request and `setRequestInterception` method from the successful source test. After the existing response assertions, require:

```js
expect(page.setRequestInterception).toBeUndefined()
expect(page.listenerCount('response')).toBe(0)
expect(page.close).toHaveBeenCalledTimes(1)
expect(context.close).toHaveBeenCalledTimes(1)
```

Replace the obsolete request-continuation-failure test with this timeout cleanup regression:

```js
test('source timeout detaches its response listener and closes Page and context', async () => {
    jest.useFakeTimers()
    const page = eventPage({
        goto: jest.fn().mockReturnValue(new Promise(() => {})),
    })
    const { browser, context } = browserWith(page)
    const tracked = settle(getSource(
        { url: 'https://example.test' },
        { browser, timeoutMs: 25 },
    ))

    try {
        await jest.advanceTimersByTimeAsync(25)
        const result = await tracked

        expect(result.status).toBe('rejected')
        expect(result.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(page.listenerCount('response')).toBe(0)
        expect(page.close).toHaveBeenCalledTimes(1)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})
```

Add listener and Page-close assertions to the existing navigation-error and content-error tests.

- [ ] **Step 3: Run the endpoint suite and verify RED**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/endpointInjection.test.js --runInBand
```

Expected: source ownership assertions fail because the current endpoint enables interception, leaves its response listener attached, and never calls `page.close()`.

- [ ] **Step 4: Implement a single-settlement source response wait**

Import `safeClosePage` and add this helper above `getSource()`:

```js
function waitForSource(page, url, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let matchingResponse = false

    const detach = () => {
      page.removeListener('response', onResponse)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (settle, value) => {
      if (settled) return
      settled = true
      detach()
      settle(value)
    }
    const onAbort = () => {
      const reason = signal?.reason instanceof Error
        ? signal.reason
        : new Error('REQUEST_ABORTED')
      finish(reject, reason)
    }
    const handleResponse = async response => {
      if (
        matchingResponse
        || ![200, 302].includes(response.status())
        || ![url, `${url}/`].includes(response.url())
      ) return

      matchingResponse = true
      await page
        .waitForNavigation({ waitUntil: 'load', timeout: 5000 })
        .catch(() => {})
      finish(resolve, await page.content())
    }
    const onResponse = response => {
      void handleResponse(response).catch(error => finish(reject, error))
    }

    page.on('response', onResponse)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }

    let navigation
    try {
      navigation = page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      })
    } catch (error) {
      finish(reject, error)
      return
    }
    void Promise.resolve(navigation).catch(error => finish(reject, error))
  })
}
```

- [ ] **Step 5: Give `getSource` deterministic Page ownership**

Replace the anonymous-listener/interception block with:

```js
return withBrowserContext(
  { browser, proxy, signal, timeoutMs },
  async (context, lifecycle) => {
    const page = await context.newPage()
    let primaryError

    try {
      if (proxy?.username && proxy?.password) {
        await page.authenticate({
          username: proxy.username,
          password: proxy.password,
        })
      }

      return await waitForSource(page, url, timeoutMs, lifecycle.signal)
    } catch (error) {
      primaryError = error
      throw error
    } finally {
      await safeClosePage(page, primaryError)
    }
  },
)
```

- [ ] **Step 6: Run endpoint and browser lifecycle suites GREEN**

Run:

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserTask.test.js tests/endpointInjection.test.js --runInBand
```

Expected: both suites pass with no open-handle, timer, or unhandled-rejection warning.

- [ ] **Step 7: Commit the source ownership fix**

```bash
git add src/endpoints/getSource.js tests/endpointInjection.test.js
git commit -m "fix: release source page resources"
```

### Task 4: Verify the complete change

**Files:**
- Verify: `src/module/browserTask.js`
- Verify: `src/endpoints/getSource.js`
- Verify: `tests/browserTask.test.js`
- Verify: `tests/endpointInjection.test.js`

- [ ] **Step 1: Run focused regressions**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserTask.test.js tests/endpointInjection.test.js --runInBand
```

Expected: all focused tests pass.

- [ ] **Step 2: Run the complete configured suite**

```bash
npm test
```

Expected: Jest exits 0 with no failed suite.

- [ ] **Step 3: Run syntax and diff validation**

```bash
node --check src/module/browserTask.js
node --check src/endpoints/getSource.js
node --check tests/browserTask.test.js
node --check tests/endpointInjection.test.js
git diff --check origin/main...HEAD
```

Expected: every command exits 0 with no output from `git diff --check`.

- [ ] **Step 4: Review the committed diff against the approved spec**

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- src/module/browserTask.js src/endpoints/getSource.js tests/browserTask.test.js tests/endpointInjection.test.js
```

Confirm that the change does not modify Kubernetes resources, worker
concurrency, Redis behavior, public request fields, or non-source endpoint
behavior.
