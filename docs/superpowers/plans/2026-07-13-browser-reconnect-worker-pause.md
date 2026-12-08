# Browser Reconnect Worker Pause Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a pod's BullMQ Worker from claiming new jobs while its Chromium browser is disconnected, then resume safely after reconnection without overriding manual pause or shutdown.

**Architecture:** Extend `BrowserManager` with a synchronous, fail-safe readiness subscription whose notifications run only after its internal browser reference changes. `QueueRuntime` consumes those notifications through an independent transient browser-pause coordinator: disconnect starts local `worker.pause(false)`, reconnect waits for that pause to settle and rechecks the latest readiness/lifecycle generation before calling `worker.resume()`. The existing permanent `runtime.pause()` and `close()` gates remain authoritative.

**Tech Stack:** Node.js 20, CommonJS, BullMQ 5.79.3, Jest.

---

### Task 1: Publish BrowserManager readiness transitions

**Files:**
- Modify: `src/module/browserManager.js`
- Test: `tests/browserManager.test.js`

- [ ] **Step 1: Write the failing readiness-order test**

Add a test that subscribes before startup, starts with `first`, emits its `disconnected` event, releases a controlled reconnect delay, and receives `second`:

```js
test('publishes readiness transitions after its browser state changes', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const reconnectDelay = deferred()
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second }),
        retryDelayMs: 1,
        sleep: jest.fn().mockReturnValue(reconnectDelay.promise),
    })
    const transitions = []
    const unsubscribe = manager.onReadyChange(ready => {
        transitions.push({ ready, observedReady: manager.isReady() })
    })

    await manager.start()
    first.emit('disconnected')
    await flushPromises()
    reconnectDelay.resolve()
    await flushPromises()

    expect(transitions).toEqual([
        { ready: true, observedReady: true },
        { ready: false, observedReady: false },
        { ready: true, observedReady: true },
    ])

    unsubscribe()
    await manager.close()
    expect(transitions).toHaveLength(3)
})
```

Add a second focused test proving a throwing readiness listener cannot fail `start()`, reconnect, or `close()`.

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```bash
npm test -- --runInBand tests/browserManager.test.js
```

Expected: FAIL because `manager.onReadyChange` does not exist.

- [ ] **Step 3: Implement the minimal readiness subscription**

In `createBrowserManager`, keep a `Set` of listeners and expose:

```js
function onReadyChange(listener) {
    if (typeof listener !== 'function') {
        throw new TypeError('Browser readiness listener must be a function')
    }
    readyListeners.add(listener)
    return () => readyListeners.delete(listener)
}
```

Notify listeners synchronously and catch each listener failure. Update ordering so:

1. successful connect assigns `browser = connectedBrowser`,
2. success observability runs,
3. listeners receive `true`;

and disconnect/close clear `browser` before listeners receive `false`. Duplicate or stale disconnect events continue to be ignored by the existing identity check.

- [ ] **Step 4: Run BrowserManager tests and verify GREEN**

Run:

```bash
npm test -- --runInBand tests/browserManager.test.js
node --check src/module/browserManager.js
node --check tests/browserManager.test.js
```

Expected: all BrowserManager tests pass and both syntax checks exit 0.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/module/browserManager.js tests/browserManager.test.js
git commit -m "fix: publish browser readiness changes"
```

### Task 2: Coordinate transient Worker pause and resume

**Files:**
- Modify: `src/queue/runtime.js`
- Test: `tests/queueRuntime.test.js`

- [ ] **Step 1: Extend the runtime test harness**

Add `FakeWorker.resume`, browser readiness listeners, and deterministic deferred pause support. `setBrowserReady(value)` must update the fake state and synchronously notify subscribers.

```js
this.resume = jest.fn(() => {
    calls.push('worker.resume')
})
```

```js
onReadyChange: jest.fn(listener => {
    browserReadyListeners.add(listener)
    return () => browserReadyListeners.delete(listener)
})
```

- [ ] **Step 2: Write failing disconnect/reconnect tests**

Cover these behaviors with focused tests:

1. after `runtime.start()`, browser false immediately makes runtime non-ready and calls exactly one `worker.pause(false)`;
2. browser true does not call `resume()` until the deferred transient pause resolves, then readiness returns;
3. false → true → false while pause is pending does not let the stale ready continuation resume;
4. a later true resumes once;
5. `runtime.pause()` or `runtime.close()` prevents all later reconnect notifications from resuming;
6. transient pause rejection is observed, logged safely, and leaves runtime non-ready.

The primary assertion shape is:

```js
harness.setBrowserReady(false)
await waitUntilCalled(harness.workerInstances[0].pause)
expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(false)
expect(runtime.isReady()).toBe(false)

harness.setBrowserReady(true)
expect(harness.workerInstances[0].resume).not.toHaveBeenCalled()
browserPause.resolve()
await new Promise(resolve => setImmediate(resolve))
expect(harness.workerInstances[0].resume).toHaveBeenCalledTimes(1)
expect(runtime.isReady()).toBe(true)
```

- [ ] **Step 3: Run the focused test and verify RED**

Run:

```bash
npm test -- --runInBand tests/queueRuntime.test.js
```

Expected: the new tests fail because browser readiness changes only affect `isReady()` and never pause/resume Worker fetching.

- [ ] **Step 4: Implement the transient browser-pause coordinator**

In `createRuntimeLifecycle`:

- subscribe to `browserManager.onReadyChange` before `start()`;
- track the latest boolean readiness and a monotonically increasing transition generation;
- keep transient browser pause state separate from the existing permanent `pausePromise`;
- on false, synchronously mark `workerReady = false`, mark the Worker run-loop stop as expected, and invoke local `worker.pause(false)` immediately;
- on true, await the corresponding transient pause and resume only if its generation is still current, BrowserManager is still ready, background health is intact, and runtime is not manually paused, closing, or closed;
- treat fulfillment of the originally observed Worker `run()` during a transient `pause(false)` as expected, not as an unexpected background-loop failure;
- preserve `worker.pause(true)` for permanent drain/close behavior;
- invalidate pending reconnect continuations before permanent pause or close;
- remove the BrowserManager listener during close;
- observe all asynchronous pause failures without unhandled rejections and keep readiness false.

Do not add `WaitingError` or change job retry/error contracts; the fix is local Worker admission control.

- [ ] **Step 5: Run runtime and related tests and verify GREEN**

Run:

```bash
npm test -- --runInBand tests/queueRuntime.test.js tests/browserManager.test.js tests/jobExecutor.test.js tests/jobWorker.test.js
node --check src/queue/runtime.js
node --check tests/queueRuntime.test.js
```

Expected: all selected suites pass, dynamic disconnect uses `pause(false)`, permanent drain still uses `pause(true)`, and no open handles remain.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/queue/runtime.js tests/queueRuntime.test.js
git commit -m "fix: pause workers during browser reconnect"
```

### Task 3: Verify and publish the review fix

**Files:**
- Verify only: all tracked files changed since `e130c8648c73c43426eacbc0f87a21e5b7a90e6c`

- [ ] **Step 1: Run the complete local verification**

Load `.env` first if it exists, then run:

```bash
npm test -- --runInBand
node --check src/module/browserManager.js
node --check src/queue/runtime.js
node --check tests/browserManager.test.js
node --check tests/queueRuntime.test.js
git diff --check e130c8648c73c43426eacbc0f87a21e5b7a90e6c..HEAD
```

Expected: every suite passes, syntax checks exit 0, and diff check emits no output.

- [ ] **Step 2: Perform two-stage review**

Request one spec-compliance review against the existing distributed-runtime design, then a separate code-quality review focused on lifecycle races, stale reconnect continuations, shutdown ordering, and BullMQ 5.79.3 pause/resume behavior. Address any Critical or Important finding with another RED/GREEN cycle.

- [ ] **Step 3: Push and verify GitHub state**

```bash
git push origin codex/distributed-k8s
gh pr checks 12 --watch --interval 10
```

Expected: the `build (20.x)` check succeeds on the pushed head.

- [ ] **Step 4: Reply in and resolve the original thread**

Reply to thread `PRRT_kwDOTRFoN86QQlqK` with the pushed commit, disconnect/reconnect race coverage, full local test count, and CI evidence. Resolve it only after the latest CI succeeds.

- [ ] **Step 5: Re-fetch all review threads**

Run the bundled `fetch_comments.py` workflow again and verify there are no unresolved, non-outdated actionable threads on the latest head.
