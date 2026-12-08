# Startup Signal Safety Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Install SIGTERM/SIGINT handling before the shared BullMQ Worker can fetch jobs and stop startup safely when termination arrives before HTTP initialization completes.

**Architecture:** Extend the existing lifecycle with an async-capable HTTP-server resolver and observable shutdown state. `main()` publishes the listen result through a one-shot deferred rendezvous, while lifecycle exclusively owns production server close and runtime cleanup under one grace deadline. Before listen starts, the resolver returns `null` immediately so shutdown can close a stalled runtime without waiting for a server that cannot yet exist; after listen starts, it returns the rendezvous. Install lifecycle before `runtime.start()` and use synchronous boundary predicates so false checks add no microtask gap.

**Tech Stack:** Node.js 20, Express 4, BullMQ, Jest 29, Node EventEmitter

---

### Task 1: Make lifecycle startup-safe

**Files:**
- Modify: `tests/lifecycle.test.js`
- Modify: `src/module/lifecycle.js`

- [ ] **Step 1: Write the failing async-server/state tests**

Add tests that install lifecycle with a deferred `getServer()` promise, verify
shutdown waits for and closes the published server in order, and prove a
non-settling resolver or close remains bounded by the total grace deadline.

```javascript
test('resolves the server lazily and exposes shutdown state', async () => {
    const calls = []
    const processObject = createProcess()
    let publishServer
    const serverRendezvous = new Promise(resolve => { publishServer = resolve })
    const lifecycle = installLifecycle({
        process: processObject,
        getServer: () => serverRendezvous,
        health: { startDraining: jest.fn(() => { calls.push('health.startDraining') }) },
        runtime: {
            pause: jest.fn(async () => { calls.push('runtime.pause') }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
    })
    const server = {
        close: jest.fn(callback => {
            calls.push('server.close')
            callback()
        }),
    }

    expect(lifecycle.isShuttingDown()).toBe(false)
    const shutdown = lifecycle.shutdown('SIGTERM')
    expect(lifecycle.isShuttingDown()).toBe(true)
    publishServer(server)
    await shutdown

    expect(calls).toEqual([
        'health.startDraining',
        'runtime.pause',
        'server.close',
        'waitForInflight',
        'runtime.close',
    ])
})
```

- [ ] **Step 2: Run the focused RED test**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/lifecycle.test.js --runInBand -t 'resolves the server lazily and exposes shutdown state'
```

Expected: FAIL until lifecycle awaits async resolver results inside its
deadline-bounded server-close operation.

- [ ] **Step 3: Implement the compatible lifecycle extension**

Accept sync or async `getServer`, preserve `server`, resolve the server only at
shutdown, and expose shutdown state.

```javascript
const resolveServer = typeof getServer === 'function' ? getServer : () => server
const serverClose = observeOperation(async () => {
    const resolvedServer = await Promise.resolve(resolveServer())
    await closeServer(resolvedServer)
})

function isShuttingDown() {
    return shutdownPromise !== null
}

return { shutdown, dispose, isShuttingDown }
```

- [ ] **Step 4: Run lifecycle tests GREEN**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/lifecycle.test.js --runInBand
```

Expected: all lifecycle tests PASS with no open-handle warning.

### Task 2: Install lifecycle before Worker startup

**Files:**
- Modify: `tests/app.test.js`
- Modify: `src/index.js`

- [ ] **Step 1: Update the bootstrap-order test first**

Expect lifecycle installation immediately after runtime construction and before
`runtime.start()`. Capture lifecycle options, assert `getServer()` returns
`null` before listen starts, and assert it returns the rendezvous resolved to the
server after startup.

```javascript
let lifecycleOptions
const lifecycle = { name: 'lifecycle', isShuttingDown: jest.fn(() => false) }
const installLifecycle = jest.fn(options => {
    calls.push('lifecycle')
    lifecycleOptions = options
    expect(options.getServer()).toBeNull()
    return lifecycle
})

expect(calls).toEqual([
    'environment',
    'config',
    'runtime.create',
    'lifecycle',
    'runtime.start',
    'app.create',
    'listen',
    'health.httpStarted:true',
])
const serverRendezvous = lifecycleOptions.getServer()
expect(serverRendezvous).toBeInstanceOf(Promise)
await expect(serverRendezvous).resolves.toBe(server)
```

- [ ] **Step 2: Add a failing signal-during-runtime-start test**

Use a real EventEmitter process and lifecycle. Start `main()` with deferred
runtime startup, emit SIGTERM, resolve startup, and assert app creation/listen
never happen, runtime pause/close run once, and `main()` resolves `null`. Add a
variant where only `runtime.close()` releases `runtime.start()`; shutdown must
call close before grace without waiting on the pre-listen server rendezvous.

- [ ] **Step 3: Add a failing signal-during-listen test**

Return a deferred listen promise, emit SIGTERM while it is pending, then resolve
it with a server. Assert lifecycle closes the late server once, HTTP health is
never marked true, runtime closes, and `main()` resolves `null`. Add variants
with a non-settling close and ordinary startup failure to prove the grace
deadline still advances runtime cleanup and preserves the original error.

- [ ] **Step 4: Run focused tests RED**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/app.test.js --runInBand -t 'bootstrap starts|SIGTERM during runtime startup|SIGTERM while listen is pending'
```

Expected: FAIL because lifecycle is installed after listen and no fake-process handler exists during either emitted signal.

- [ ] **Step 5: Implement early installation and startup checks**

Declare `lifecycle` with mutable startup resources and create a one-shot deferred
server rendezvous. Install lifecycle with `getServer: () => serverRendezvous`
before `runtime.start()`, gated by `listenStarted` so it returns `null` until
listen can create a server. Set `listenStarted` immediately before invoking
listen. Publish `null` when startup stops before listen, or the actual server
immediately after listen resolves. Use a synchronous predicate at each boundary,
awaiting teardown only on the interrupted path:

```javascript
getServer: () => (listenStarted ? serverRendezvous : null)

listenStarted = true
server = await listen(app, config.port)
publishServer(server)
```

Then use the synchronous boundary predicate:

```javascript
function isStartupInterrupted() {
    return lifecycle?.isShuttingDown?.() === true
}

async function stopInterruptedStartup() {
    publishServer(server)
    await Promise.resolve(lifecycle.shutdown('startup'))
    await disposeLifecycle()
}
```

Return `null` after interrupted teardown. Set request timeout and HTTP-started
health only after the synchronous post-listen check. On ordinary failure,
publish server/`null`, set health false best-effort, invoke
`shutdown('startup-failure')` under cleanup protection, and always dispose.
Only injected lifecycle doubles without `shutdown()` use direct fallback close.

- [ ] **Step 6: Run app and lifecycle tests GREEN**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/app.test.js tests/lifecycle.test.js --runInBand --detectOpenHandles
```

Expected: both suites PASS with no open-handle warning.

### Task 3: Verify and publish PR #12

**Files:**
- Verify: `src/index.js`
- Verify: `src/module/lifecycle.js`
- Verify: `tests/app.test.js`
- Verify: `tests/lifecycle.test.js`
- Verify: `docs/superpowers/specs/2026-07-11-startup-signal-safety-design.md`
- Verify: `docs/superpowers/plans/2026-07-11-startup-signal-safety.md`

- [ ] **Step 1: Run the complete suite**

```bash
npm test
```

Expected: all non-E2E suites PASS with zero failures and no open-handle warning.

- [ ] **Step 2: Run static checks**

```bash
git diff --check
git diff --check origin/main...HEAD
git status --short
```

Expected: no whitespace errors; only the six intended tracked files change, while `.learnings/` remains untracked and excluded.

- [ ] **Step 3: Commit only intended files**

```bash
git add src/index.js src/module/lifecycle.js tests/app.test.js tests/lifecycle.test.js docs/superpowers/specs/2026-07-11-startup-signal-safety-design.md docs/superpowers/plans/2026-07-11-startup-signal-safety.md
git commit -m 'fix: handle termination during startup'
```

- [ ] **Step 4: Push and verify PR #12**

```bash
git push origin codex/distributed-k8s
gh pr view 12 --json url,headRefOid,state,isDraft,statusCheckRollup
```

Expected: PR #12 points to the new local HEAD and GitHub CI starts for that SHA.
