# Distributed CF Clearance Scraper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the per-process browser queue with a synchronous BullMQ-backed global queue so any Kubernetes replica can execute any request while preserving the existing HTTP API.

**Architecture:** Every Pod runs Express, a BullMQ producer/event listener, a BullMQ worker, and one Chromium instance. Every request is encrypted and queued in Redis DB 5, processed by any worker, written to a short-lived encrypted result key, and returned by the API Pod that owns the original HTTP connection.

**Tech Stack:** Node.js 20 CommonJS, Express 4, BullMQ 5.79.3, ioredis 5.11.1, prom-client 15.1.3, Puppeteer Real Browser, Jest/Supertest, Redis 6.2, Docker, Kubernetes/Helm/Argo CD.

**Design spec:** `docs/superpowers/specs/2026-07-10-distributed-cf-clearance-scraper-design.md`

---

## Execution constraints

- Before Task 1, create an isolated worktree using `using-git-worktrees`.
- Load the project `.env` before repository commands if one exists in the execution worktree.
- Follow TDD for every behavior change: failing test, observed failure, minimal implementation, passing test.
- Do not use production Redis for automated tests. Integration tests use a disposable Redis 6.2 container on port 16379 and DB 15.
- Do not deploy, push a release tag, create Kubernetes Secrets, or mutate the cluster without separate user authorization.
- Commit only files listed by the active task. Preserve unrelated untracked files.

## File map

### Application composition

- Create `src/config.js`: strict environment parsing and validation.
- Create `src/app.js`: Express factory with injected queue, health, metrics, and logger.
- Rewrite `src/index.js`: production bootstrap without browser or queue globals.

### Browser execution

- Create `src/module/browserManager.js`: Chromium lifecycle and readiness.
- Create `src/module/browserTask.js`: abortable timeout and idempotent context cleanup.
- Create `src/module/jobExecutor.js`: mode dispatch and response shaping.
- Modify all files under `src/endpoints/` to accept injected runtime dependencies.
- Delete `src/module/createBrowser.js` after migration.

### Distributed queue

- Create `src/queue/payloadCodec.js`: AES-256-GCM and gzip codec.
- Create `src/queue/resultStore.js`: encrypted one-shot result keys.
- Create `src/queue/jobWorker.js`: worker processor, deadline, cancellation, retries.
- Create `src/queue/jobProducer.js`: admission, enqueue, synchronous wait, cancellation.
- Create `src/queue/redisHealth.js`: Redis readiness and memory high-watermark state.
- Create `src/queue/runtime.js`: Redis/BullMQ connection assembly and lifecycle.
- Delete `src/module/requestQueue.js` after migration.

### Lifecycle and observability

- Create `src/module/healthState.js`: startup/readiness/liveness state.
- Create `src/module/lifecycle.js`: draining and ordered shutdown.
- Rewrite `src/module/requestMetrics.js`: isolated prom-client metrics facade.
- Create `src/module/logger.js`: redacted structured JSON logs.

### Tests and operations

- Create focused tests matching every new module.
- Delete `tests/requestQueue.test.js` after distributed coverage exists.
- Add `docker-compose.test.yml` and Redis-backed integration tests.
- Update `Dockerfile`, `docker-compose.yml`, `README.md`, and the Grafana dashboard.
- Update `teams/crawler/prod-core/cf-clearance-scraper-prod.yaml` in `jobright-ai/kubernetes` with its regression test.

---

### Task 1: Install dependencies and implement strict configuration

**Files:**
- Create: `src/config.js`
- Create: `tests/config.test.js`
- Modify: `package.json`
- Modify: `package-lock.json`

- [ ] **Step 1: Write failing configuration tests**

```js
const { loadConfig } = require('../src/config')

const key = Buffer.alloc(32, 7).toString('base64')
const validEnv = overrides => ({
    PORT: '3000', REDIS_HOST: '127.0.0.1', REDIS_PORT: '6379', REDIS_DB: '5',
    QUEUE_PREFIX: 'cfcs', QUEUE_NAME: 'cf-clearance-scraper-v1',
    WORKER_CONCURRENCY: '6', QUEUE_MAX_WAITING: '100',
    QUEUE_WAIT_TIMEOUT_MS: '110000', BROWSER_TIMEOUT_MS: '60000',
    REQUEST_DEADLINE_MS: '175000', JOB_ATTEMPTS: '2', JOB_BACKOFF_MS: '1000',
    RESULT_TTL_SECONDS: '60', MAX_RESULT_BYTES: '10485760',
    RESULT_COMPRESSION: 'gzip', REDIS_MEMORY_REJECT_PERCENT: '85',
    QUEUE_ENCRYPTION_KEY: key, ...overrides,
})

test('loads approved defaults', () => {
    expect(loadConfig(validEnv())).toMatchObject({
        port: 3000,
        redis: { host: '127.0.0.1', port: 6379, db: 5, rejectPercent: 85 },
        queue: { name: 'cf-clearance-scraper-v1', workerConcurrency: 6, maxWaiting: 100 },
        timeouts: { queueWaitMs: 110000, browserMs: 60000, requestMs: 175000 },
    })
})

test.each(['browserLimit', 'timeOut', 'queueTimeout', 'authToken', 'clientKey'])(
    'rejects legacy variable %s',
    name => expect(() => loadConfig(validEnv({ [name]: '1' })))
        .toThrow(`Unsupported legacy environment variable: ${name}`),
)

test('validates the timeout budget', () => {
    expect(() => loadConfig(validEnv({ REQUEST_DEADLINE_MS: '170000' })))
        .toThrow('QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS must be less than REQUEST_DEADLINE_MS')
})

test('requires a 32-byte encryption key', () => {
    expect(() => loadConfig(validEnv({ QUEUE_ENCRYPTION_KEY: 'bad' })))
        .toThrow('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
})
```

- [ ] **Step 2: Run the focused test and verify it fails**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/config.test.js --runInBand
```

Expected: FAIL with `Cannot find module '../src/config'`.

- [ ] **Step 3: Install exact dependencies**

```bash
npm install --save-exact bullmq@5.79.3 ioredis@5.11.1 prom-client@15.1.3
```

- [ ] **Step 4: Implement `src/config.js`**

```js
const LEGACY_ENV_NAMES = ['browserLimit', 'timeOut', 'queueTimeout', 'authToken', 'clientKey']

function integer(env, name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    const value = Number(env[name] ?? fallback)
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
}

function loadConfig(env = process.env) {
    for (const name of LEGACY_ENV_NAMES) {
        if (Object.prototype.hasOwnProperty.call(env, name)) {
            throw new Error(`Unsupported legacy environment variable: ${name}`)
        }
    }
    if (!env.REDIS_HOST) throw new Error('REDIS_HOST is required')
    const encryptionKey = Buffer.from(env.QUEUE_ENCRYPTION_KEY || '', 'base64')
    if (encryptionKey.length !== 32) throw new Error('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
    const queueWaitMs = integer(env, 'QUEUE_WAIT_TIMEOUT_MS', 110000)
    const browserMs = integer(env, 'BROWSER_TIMEOUT_MS', 60000)
    const requestMs = integer(env, 'REQUEST_DEADLINE_MS', 175000)
    if (queueWaitMs + browserMs >= requestMs) {
        throw new Error('QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS must be less than REQUEST_DEADLINE_MS')
    }
    const queueName = env.QUEUE_NAME || 'cf-clearance-scraper-v1'
    if (queueName.includes(':')) throw new Error('QUEUE_NAME must not contain :')
    if ((env.RESULT_COMPRESSION || 'gzip') !== 'gzip') throw new Error('RESULT_COMPRESSION must be gzip')
    return Object.freeze({
        port: integer(env, 'PORT', 3000, { max: 65535 }),
        clientKey: env.CLIENT_KEY || null,
        authToken: env.AUTH_TOKEN || null,
        redis: {
            host: env.REDIS_HOST,
            port: integer(env, 'REDIS_PORT', 6379, { max: 65535 }),
            db: integer(env, 'REDIS_DB', 5, { min: 0, max: 15 }),
            rejectPercent: integer(env, 'REDIS_MEMORY_REJECT_PERCENT', 85, { max: 100 }),
        },
        queue: {
            prefix: env.QUEUE_PREFIX || 'cfcs', name: queueName,
            workerConcurrency: integer(env, 'WORKER_CONCURRENCY', 6),
            maxWaiting: integer(env, 'QUEUE_MAX_WAITING', 100),
            attempts: integer(env, 'JOB_ATTEMPTS', 2),
            backoffMs: integer(env, 'JOB_BACKOFF_MS', 1000),
        },
        timeouts: { queueWaitMs, browserMs, requestMs },
        result: {
            ttlSeconds: integer(env, 'RESULT_TTL_SECONDS', 60),
            maxBytes: integer(env, 'MAX_RESULT_BYTES', 10485760),
            compression: 'gzip',
        },
        encryptionKey,
    })
}

module.exports = { LEGACY_ENV_NAMES, loadConfig }
```

- [ ] **Step 5: Run the focused test and verify 4 tests pass**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/config.test.js --runInBand
```

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/config.js tests/config.test.js
git commit -m "feat: add distributed runtime configuration"
```

---

### Task 2: Encrypt payloads and compress encrypted results

**Files:**
- Create: `src/queue/payloadCodec.js`
- Create: `tests/payloadCodec.test.js`

- [ ] **Step 1: Write failing codec tests**

```js
const { createPayloadCodec } = require('../src/queue/payloadCodec')
const codec = createPayloadCodec({ key: Buffer.alloc(32, 9), maxResultBytes: 4096 })

test('hides and restores sensitive payload fields', async () => {
    const encoded = await codec.encodePayload({ proxy: { password: 'secret' } })
    expect(JSON.stringify(encoded)).not.toContain('secret')
    await expect(codec.decodePayload(encoded)).resolves.toEqual({ proxy: { password: 'secret' } })
})

test('gzip-compresses and restores results', async () => {
    const result = { code: 200, source: 'x'.repeat(1000) }
    const encoded = await codec.encodeResult(result)
    expect(encoded.compression).toBe('gzip')
    await expect(codec.decodeResult(encoded)).resolves.toEqual(result)
})

test('rejects oversized uncompressed results', async () => {
    const small = createPayloadCodec({ key: Buffer.alloc(32, 9), maxResultBytes: 32 })
    await expect(small.encodeResult({ source: 'x'.repeat(100) }))
        .rejects.toMatchObject({ code: 'RESULT_TOO_LARGE', retryable: false })
})

test('rejects tampered ciphertext', async () => {
    const encoded = await codec.encodePayload({ mode: 'source' })
    encoded.tag = Buffer.alloc(16).toString('base64')
    await expect(codec.decodePayload(encoded)).rejects.toThrow()
})
```

- [ ] **Step 2: Run the test and verify the missing-module failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/payloadCodec.test.js --runInBand
```

Expected: FAIL with a missing `src/queue/payloadCodec.js` module.

- [ ] **Step 3: Implement the codec using Node `crypto` and `zlib`**

Export `createPayloadCodec({ key, maxResultBytes })` with `encodePayload`, `decodePayload`, `encodeResult`, and `decodeResult`. Every envelope contains `version`, `cipher`, `compression`, `iv`, `tag`, `data`, and `originalBytes`; use a fresh 12-byte IV and AES-256-GCM for every encode. Check result size before gzip.

- [ ] **Step 4: Run the codec test and verify 4 tests pass**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/payloadCodec.test.js --runInBand
```

- [ ] **Step 5: Commit**

```bash
git add src/queue/payloadCodec.js tests/payloadCodec.test.js
git commit -m "feat: encrypt queue payloads and results"
```

---

### Task 3: Implement one-shot Redis result storage

**Files:**
- Create: `src/queue/resultStore.js`
- Create: `tests/resultStore.test.js`

- [ ] **Step 1: Write a failing Redis-fake test**

```js
const { createResultStore } = require('../src/queue/resultStore')

test('stores with TTL and consumes once', async () => {
    const redis = { set: jest.fn(), getdel: jest.fn().mockResolvedValueOnce('{"v":1}').mockResolvedValueOnce(null), del: jest.fn() }
    const codec = { encodeResult: jest.fn().mockResolvedValue({ v: 1 }), decodeResult: jest.fn().mockResolvedValue({ code: 200 }) }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })
    await expect(store.put('job-1', { code: 200 })).resolves.toEqual({ resultKey: 'cfcs:result:job-1' })
    expect(redis.set).toHaveBeenCalledWith('cfcs:result:job-1', '{"v":1}', 'EX', 60)
    await expect(store.take('job-1')).resolves.toEqual({ code: 200 })
    await expect(store.take('job-1')).resolves.toBeNull()
})
```

- [ ] **Step 2: Run and verify failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/resultStore.test.js --runInBand
```

Expected: FAIL with a missing `src/queue/resultStore.js` module.

- [ ] **Step 3: Implement `createResultStore({ redis, codec, prefix, ttlSeconds })`**

Use `SET key value EX ttl`, Redis 6.2 `GETDEL`, and `DEL`. Return `{ resultKey }` from `put`, decoded data or null from `take`, and make `remove` idempotent.

- [ ] **Step 4: Run result-store and codec tests**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/resultStore.test.js tests/payloadCodec.test.js --runInBand
```

- [ ] **Step 5: Commit**

```bash
git add src/queue/resultStore.js tests/resultStore.test.js
git commit -m "feat: add expiring Redis result storage"
```

---

### Task 4: Replace global browser startup with BrowserManager

**Files:**
- Create: `src/module/browserManager.js`
- Create: `tests/browserManager.test.js`
- Preserve: `src/module/browserDiagnostics.js`
- Preserve: `src/module/browserLaunchOptions.js`

- [ ] **Step 1: Write failing BrowserManager tests**

```js
const { EventEmitter } = require('events')
const { createBrowserManager } = require('../src/module/browserManager')

function fakeBrowser() {
    const browser = new EventEmitter()
    browser.close = jest.fn().mockResolvedValue()
    return browser
}

test('becomes ready after connect', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({ connect: jest.fn().mockResolvedValue({ browser }), launchOptions: {}, retryDelayMs: 1, sleep: () => Promise.resolve() })
    await manager.start()
    expect(manager.isReady()).toBe(true)
    expect(manager.getBrowser()).toBe(browser)
})

test('reconnects after disconnect', async () => {
    const first = fakeBrowser(), second = fakeBrowser()
    const connect = jest.fn().mockResolvedValueOnce({ browser: first }).mockResolvedValueOnce({ browser: second })
    const manager = createBrowserManager({ connect, launchOptions: {}, retryDelayMs: 1, sleep: () => Promise.resolve() })
    await manager.start()
    first.emit('disconnected')
    await new Promise(setImmediate)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(manager.getBrowser()).toBe(second)
})

test('does not reconnect after close', async () => {
    const browser = fakeBrowser()
    const connect = jest.fn().mockResolvedValue({ browser })
    const manager = createBrowserManager({ connect, launchOptions: {}, retryDelayMs: 1, sleep: () => Promise.resolve() })
    await manager.start()
    await manager.close()
    browser.emit('disconnected')
    await new Promise(setImmediate)
    expect(connect).toHaveBeenCalledTimes(1)
})
```

- [ ] **Step 2: Run and verify failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserManager.test.js --runInBand
```

Expected: FAIL with a missing `src/module/browserManager.js` module.

- [ ] **Step 3: Implement BrowserManager**

Own `browser`, `starting`, `stopping`, and `launchAttempt`; deduplicate concurrent `start()` calls; throw `BROWSER_NOT_READY` from `getBrowser()`; schedule one reconnect after disconnect; prevent reconnect after `close()`. Reuse the existing browser diagnostic functions.

- [ ] **Step 4: Run BrowserManager plus existing diagnostics/options tests**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserManager.test.js tests/browserDiagnostics.test.js tests/browserLaunchOptions.test.js --runInBand
```

- [ ] **Step 5: Commit**

```bash
git add src/module/browserManager.js tests/browserManager.test.js
git commit -m "refactor: encapsulate chromium lifecycle"
```

---

### Task 5: Make browser contexts abortable and remove endpoint globals

**Files:**
- Create: `src/module/browserTask.js`
- Create: `tests/browserTask.test.js`
- Modify: `src/endpoints/getSource.js`
- Modify: `src/endpoints/solveTurnstile.min.js`
- Modify: `src/endpoints/solveTurnstile.max.js`
- Modify: `src/endpoints/wafSession.js`

- [ ] **Step 1: Write failing context-lifecycle tests**

Create tests proving `withBrowserContext` passes the created context to an operation, closes once on success, closes once on failure, rejects with `BROWSER_TIMEOUT` on timeout, rejects with `REQUEST_ABORTED` on signal abort, and suppresses only a late `Target.disposeBrowserContext` cleanup error. Use Jest fake timers and `context.close = jest.fn()`.

- [ ] **Step 2: Run and verify the missing-module failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserTask.test.js --runInBand
```

- [ ] **Step 3: Implement `src/module/browserTask.js`**

Export these exact functions:

```js
const closedContexts = new WeakSet()

function serviceError(code, statusCode, retryable) {
    return Object.assign(new Error(code), { code, statusCode, retryable })
}

async function safeCloseContext(context) {
    if (!context || closedContexts.has(context)) return
    closedContexts.add(context)
    try {
        await context.close()
    } catch (error) {
        if (!String(error?.message).includes('Target.disposeBrowserContext')) throw error
    }
}

async function withBrowserContext({ browser, proxy, signal, timeoutMs }, operation) {
    if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 499, false)
    const context = await browser.createBrowserContext({
        proxyServer: proxy ? `http://${proxy.host}:${proxy.port}` : undefined,
    })
    let rejectAbort
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject })
    const onAbort = () => rejectAbort(serviceError('REQUEST_ABORTED', 499, false))
    signal?.addEventListener('abort', onAbort, { once: true })
    let rejectTimeout
    const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject })
    const timer = setTimeout(() => rejectTimeout(serviceError('BROWSER_TIMEOUT', 504, true)), timeoutMs)
    try {
        return await Promise.race([operation(context), abortPromise, timeoutPromise])
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        await safeCloseContext(context)
    }
}
```

Export `serviceError` for focused tests.

- [ ] **Step 4: Refactor all four endpoint signatures**

Each endpoint must export `async function endpoint(data, { browser, signal, timeoutMs })`. Wrap its full existing page operation with `withBrowserContext({ browser, proxy: data.proxy, signal, timeoutMs }, async context => ...)`. Preserve proxy authentication, request interception, URL/status matching, Turnstile extraction, token validation, WAF cookies/headers, and `findAcceptLanguage`. Remove all reads of `global.browser/global.timeOut`, endpoint-local timers, and endpoint-local context close calls.

- [ ] **Step 5: Run focused, default, and optional external tests**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/browserTask.test.js --runInBand
npm test
```

Run `npm run test:e2e` only when external targets are reachable; report connectivity failure separately.

- [ ] **Step 6: Commit**

```bash
git add src/module/browserTask.js tests/browserTask.test.js src/endpoints
git commit -m "refactor: make browser jobs abortable"
```

---

### Task 6: Dispatch modes through JobExecutor

**Files:**
- Create: `src/module/jobExecutor.js`
- Create: `tests/jobExecutor.test.js`

- [ ] **Step 1: Write failing table-driven tests**

```js
const { createJobExecutor } = require('../src/module/jobExecutor')

test.each([
    ['source', 'getSource', 'html', { source: 'html', code: 200 }],
    ['turnstile-min', 'solveTurnstileMin', 'token-1', { token: 'token-1', code: 200 }],
    ['turnstile-max', 'solveTurnstileMax', 'token-2', { token: 'token-2', code: 200 }],
    ['waf-session', 'wafSession', { cookies: [], headers: {} }, { cookies: [], headers: {}, code: 200 }],
])('dispatches %s', async (mode, dependency, returned, expected) => {
    const endpoints = {
        getSource: jest.fn(), solveTurnstileMin: jest.fn(),
        solveTurnstileMax: jest.fn(), wafSession: jest.fn(),
    }
    endpoints[dependency].mockResolvedValue(returned)
    const browser = {}
    const executor = createJobExecutor({
        browserManager: { getBrowser: () => browser },
        browserTimeoutMs: 60000,
        endpoints,
    })
    await expect(executor.execute(
        { mode, url: 'https://example.com' },
        { signal: new AbortController().signal },
    )).resolves.toEqual(expected)
    expect(endpoints[dependency]).toHaveBeenCalledWith(
        expect.objectContaining({ mode }),
        { browser, signal: expect.any(AbortSignal), timeoutMs: 60000 },
    )
})
```

Add one test proving errors with `code/statusCode/retryable` preserve those fields and unknown errors map to non-retryable status 500.

- [ ] **Step 2: Run and verify failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobExecutor.test.js --runInBand
```

Expected: FAIL with a missing `src/module/jobExecutor.js` module.

- [ ] **Step 3: Implement `createJobExecutor`**

Use an explicit mode-to-endpoint map, injected dependencies, `browserManager.getBrowser()`, and the supplied AbortSignal. Return exactly the four existing success response shapes from the tests.

- [ ] **Step 4: Run JobExecutor and endpoint unit tests**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobExecutor.test.js --runInBand
```

- [ ] **Step 5: Commit**

```bash
git add src/module/jobExecutor.js tests/jobExecutor.test.js
git commit -m "feat: add injectable browser job executor"
```

---

### Task 7: Add Redis health and the BullMQ worker processor

**Files:**
- Create: `src/queue/redisHealth.js`
- Create: `src/queue/jobWorker.js`
- Create: `tests/redisHealth.test.js`
- Create: `tests/jobWorker.test.js`

- [ ] **Step 1: Write failing Redis health tests**

Use an injected Redis fake returning:

```text
# Memory
used_memory:17000000000
maxmemory:48000000000
maxmemory_policy:allkeys-lru
```

Assert connected state, 35.42% utilization, and `accepting=true`; use a second response at 90% and assert `accepting=false` with an 85% reject threshold.

- [ ] **Step 2: Write failing worker processor tests**

With fake codec, executor, result store, Redis cancellation lookup, and clock, assert encrypted data is decoded, expired jobs fail before execution, successful results return `{ resultKey }`, a cancellation key aborts the executor signal, non-retryable errors become BullMQ `UnrecoverableError`, and timers/pollers are cleared.

- [ ] **Step 3: Run both suites and verify missing modules**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/redisHealth.test.js tests/jobWorker.test.js --runInBand
```

Expected: FAIL with missing Redis health and job worker modules.

- [ ] **Step 4: Implement `createRedisHealth`**

Expose `start`, `stop`, `isConnected`, `isAccepting`, and `snapshot`. Poll `INFO memory` every five seconds; parse `used_memory/maxmemory`; mark non-accepting on connection failure or high watermark. Never change Redis configuration.

- [ ] **Step 5: Implement `createJobProcessor`**

The factory receives `{ codec, executor, resultStore, redis, prefix, clock, cancelPollMs }` and returns the async BullMQ processor. It validates `deadlineAt`, sets a deadline timer, polls `${prefix}:cancel:${job.id}`, executes with an AbortSignal, stores the result, and maps non-retryable failures to `UnrecoverableError`.

- [ ] **Step 6: Run both focused suites**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/redisHealth.test.js tests/jobWorker.test.js --runInBand
```

- [ ] **Step 7: Commit**

```bash
git add src/queue/redisHealth.js src/queue/jobWorker.js tests/redisHealth.test.js tests/jobWorker.test.js
git commit -m "feat: process distributed browser jobs"
```

---

### Task 8: Implement synchronous producer admission, waiting, and cancellation

**Files:**
- Create: `src/queue/jobProducer.js`
- Create: `tests/jobProducer.test.js`

- [ ] **Step 1: Write failing producer tests**

Cover all cases below with injected Queue, QueueEvents, Redis health, codec, result store, timers, clock, and UUID generator:

1. waiting count at the limit rejects with status 429;
2. accepted jobs include encrypted payload, `createdAt`, `deadlineAt`, attempts 2, one-second exponential backoff, completed retention 300s/1000, failed retention 86400s/10000;
3. completion calls `resultStore.take(jobId)`;
4. a waiting job at 110 seconds is removed and returns 429;
5. an active job at 110 seconds continues until the 175-second deadline;
6. client abort removes waiting jobs and sets a 175-second cancellation key for active jobs;
7. Redis health rejection returns 503 before `queue.add`.

- [ ] **Step 2: Run and verify failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobProducer.test.js --runInBand
```

Expected: FAIL with a missing `src/queue/jobProducer.js` module.

- [ ] **Step 3: Implement `createJobProducer`**

Expose:

```js
async function submit(data, { signal, requestId = crypto.randomUUID() } = {})
```

Compute one absolute deadline, encrypt a version-1 envelope, perform soft waiting-count admission, add the job, inspect its state at queue-wait timeout, wait with `job.waitUntilFinished(queueEvents, deadlineAt - clock.now())`, take the result once, and clean listeners/timers in `finally`. Stable errors are `QUEUE_FULL` 429, `QUEUE_TIMEOUT` 429, `REDIS_UNAVAILABLE` 503, and `REQUEST_TIMEOUT` 504.

- [ ] **Step 4: Run the producer suite**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/jobProducer.test.js --runInBand
```

- [ ] **Step 5: Commit**

```bash
git add src/queue/jobProducer.js tests/jobProducer.test.js
git commit -m "feat: add synchronous global queue producer"
```

---

### Task 9: Assemble Redis and BullMQ runtime connections

**Files:**
- Create: `src/queue/runtime.js`
- Create: `tests/queueRuntime.test.js`

- [ ] **Step 1: Write failing assembly tests**

Assert producer Redis uses `maxRetriesPerRequest: 1` and `enableOfflineQueue: false`; Worker Redis uses `maxRetriesPerRequest: null`; Queue/QueueEvents/Worker share name and prefix; Worker concurrency comes from config; Worker starts after BrowserManager and QueueEvents; pause stops fetching; close is idempotent and ordered.

- [ ] **Step 2: Run and verify failure**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/queueRuntime.test.js --runInBand
```

Expected: FAIL with a missing `src/queue/runtime.js` module.

- [ ] **Step 3: Implement `createQueueRuntime`**

Use real `ioredis`, `Queue`, `QueueEvents`, and `Worker` as defaults with injectable constructors for tests. Assemble codec, result store, Redis health, processor, producer, BrowserManager, `start`, `pause`, `close`, `isReady`, and `snapshot`. Do not expose Redis clients to Express.

- [ ] **Step 4: Run all queue unit tests without open handles**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/payloadCodec.test.js tests/resultStore.test.js tests/redisHealth.test.js tests/jobWorker.test.js tests/jobProducer.test.js tests/queueRuntime.test.js --runInBand --detectOpenHandles
```

- [ ] **Step 5: Commit**

```bash
git add src/queue/runtime.js tests/queueRuntime.test.js
git commit -m "feat: assemble BullMQ runtime"
```

---

### Task 10: Route the Express API through JobProducer

**Files:**
- Create: `src/app.js`
- Rewrite: `src/index.js`
- Modify: `tests/health.test.js`
- Modify: `tests/clientKey.test.js`
- Modify: `tests/validate.test.js`
- Create: `tests/app.test.js`
- Delete: `tests/requestQueue.test.js`
- Delete: `src/module/requestQueue.js`
- Delete: `src/module/createBrowser.js`

- [ ] **Step 1: Rewrite HTTP tests around `createApp`**

```js
const { createApp } = require('../src/app')

const fakeHealthyState = () => ({
    isLive: () => true,
    isStarted: () => true,
    isReady: () => true,
    snapshot: () => ({ live: true, started: true, ready: true }),
})
const fakeMetrics = () => ({
    contentType: 'text/plain; version=0.0.4; charset=utf-8',
    render: jest.fn().mockResolvedValue(''),
    startHttpRequest: jest.fn(() => () => {}),
})
const fakeLogger = () => ({ info: jest.fn(), error: jest.fn() })

const app = createApp({
    config: { clientKey: null, authToken: null },
    producer: { submit: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }) },
    health: fakeHealthyState(), metrics: fakeMetrics(), logger: fakeLogger(),
})
```

Assert validation 400, uppercase `CLIENT_KEY` configuration with existing request locations, uppercase `AUTH_TOKEN` configuration with body `authToken`, success passthrough, 429/503/504 mapping, 404, and AbortSignal propagation. Remove assertions based on negative `browserLimit` or the local queue.

- [ ] **Step 2: Run HTTP tests and verify old-entrypoint failures**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/app.test.js tests/clientKey.test.js tests/validate.test.js --runInBand
```

Expected: FAIL because `src/app.js` is missing and old tests still depend on the local queue.

- [ ] **Step 3: Implement `createApp`**

Move parsers, CORS, validation, timing-safe auth, request abort wiring, POST routing, diagnostics, metrics, and 404 into `src/app.js`. The POST route calls only `producer.submit(data, { signal, requestId })`.

- [ ] **Step 4: Rewrite `src/index.js` as bootstrap**

Export `main`; invoke it only under `require.main === module`. Use this order:

```text
loadConfig -> logger/metrics/health -> BrowserManager -> QueueRuntime ->
runtime.start -> createApp -> listen -> install signal lifecycle
```

- [ ] **Step 5: Remove obsolete local runtime files**

```bash
rg -n 'requestQueue|createBrowser|global\.(browser|timeOut|browserLimit|requestQueue)' src tests
```

After production callers are gone, delete the two modules and `tests/requestQueue.test.js`.

- [ ] **Step 6: Run defaults and verify old env usage is gone**

```bash
npm test
rg -n 'process\.env\.(browserLimit|timeOut|queueTimeout|authToken|clientKey)' tests
```

Expected: tests pass and the search has no matches.

- [ ] **Step 7: Commit**

```bash
git add src/app.js src/index.js tests/app.test.js tests/health.test.js tests/clientKey.test.js tests/validate.test.js
git add -u src/module/requestQueue.js src/module/createBrowser.js tests/requestQueue.test.js
git commit -m "feat: route synchronous API through BullMQ"
```

---

### Task 11: Add probes and graceful draining

**Files:**
- Create: `src/module/healthState.js`
- Create: `src/module/lifecycle.js`
- Create: `tests/healthState.test.js`
- Create: `tests/lifecycle.test.js`
- Modify: `src/app.js`
- Modify: `src/index.js`

- [ ] **Step 1: Write failing health tests**

Assert liveness remains true during Redis/browser outages; startup requires Redis, QueueEvents, Worker, and browser; readiness also requires `draining=false`; entering drain immediately makes readiness false; `/health` returns dependency diagnostics.

- [ ] **Step 2: Write failing shutdown-order tests**

Assert this exact sequence and idempotency:

```text
health.startDraining -> runtime.pause -> server.close ->
waitForInflight -> runtime.close
```

- [ ] **Step 3: Run and verify failures**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/healthState.test.js tests/lifecycle.test.js --runInBand
```

Expected: FAIL with missing health-state and lifecycle modules.

- [ ] **Step 4: Implement health and lifecycle modules**

`createHealthState()` exposes dependency setters, `startDraining`, `isLive`, `isStarted`, `isReady`, and `snapshot`. `installLifecycle({ process, server, runtime, health, graceMs: 195000 })` installs SIGTERM/SIGINT and exposes `shutdown(signal)`.

- [ ] **Step 5: Wire routes and server timeout**

Add `/startupz`, `/readyz`, `/livez`, and diagnostic `/health`. Set Node request timeout above 175 seconds and below the 200-second Ingress timeout.

- [ ] **Step 6: Run focused and full tests without leaked handles**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/healthState.test.js tests/lifecycle.test.js tests/health.test.js --runInBand --detectOpenHandles
npm test
```

- [ ] **Step 7: Commit**

```bash
git add src/module/healthState.js src/module/lifecycle.js src/app.js src/index.js tests/healthState.test.js tests/lifecycle.test.js
git commit -m "feat: add probes and graceful draining"
```

---

### Task 12: Replace custom metrics and add redacted JSON logs

**Files:**
- Rewrite: `src/module/requestMetrics.js`
- Create: `src/module/logger.js`
- Create: `tests/logger.test.js`
- Rewrite: `tests/metrics.test.js`
- Modify: queue, browser, app, and lifecycle modules
- Modify: `docs/cf-clearance-scraper-grafana-dashboard.json`

- [ ] **Step 1: Write failing metrics tests with a fresh Registry**

Assert rendered text contains these metric families:

```text
cf_clearance_scraper_http_requests_in_flight
cf_clearance_scraper_worker_active_jobs
cf_clearance_scraper_queue_waiting_jobs
cf_clearance_scraper_queue_oldest_wait_seconds
cf_clearance_scraper_jobs_completed_total
cf_clearance_scraper_jobs_failed_total
cf_clearance_scraper_jobs_stalled_total
cf_clearance_scraper_queue_wait_seconds
cf_clearance_scraper_job_execution_seconds
cf_clearance_scraper_request_duration_seconds
cf_clearance_scraper_browser_restarts_total
cf_clearance_scraper_redis_connection_errors_total
cf_clearance_scraper_result_bytes
```

- [ ] **Step 2: Write failing logger-redaction tests**

Pass proxy password, cookies, token, HTML source, client key, URL query, requestId, and jobId. Assert output keeps requestId/jobId/mode/timings, removes sensitive values, and logs only URL origin/hostname.

- [ ] **Step 3: Run and verify failures**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/metrics.test.js tests/logger.test.js --runInBand
```

Expected: FAIL because the logger and new metric families do not exist.

- [ ] **Step 4: Implement metrics and logger facades**

Use low-cardinality labels only: `mode`, `outcome`, `attempt`, `pod`. Global queue gauges are duplicated per Pod and queried with `max()`. Local worker/HTTP values aggregate with `sum()`. Never label by URL, requestId, or jobId.

- [ ] **Step 5: Instrument all stages**

Record enqueue, queue wait, worker start/completion/failure/stall, browser reconnect, result bytes, HTTP status, Redis error, and total duration. Emit JSON logs with requestId, jobId, mode, pod, attempt, queueWaitMs, executionMs, totalMs, and outcome.

- [ ] **Step 6: Update Grafana JSON intentionally**

Preserve title and variables; replace local queue queries; add global waiting, oldest age, active jobs by Pod, failure ratio, stalls, p95 latency, Redis memory ratio, and browser restarts. Confirm the currently untracked dashboard is intentionally owned before staging.

- [ ] **Step 7: Verify tests and dashboard JSON**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/metrics.test.js tests/logger.test.js --runInBand
jq empty docs/cf-clearance-scraper-grafana-dashboard.json
```

- [ ] **Step 8: Commit**

```bash
git add src/module/requestMetrics.js src/module/logger.js src/app.js src/index.js src/module/browserManager.js src/module/jobExecutor.js src/module/lifecycle.js src/queue/jobProducer.js src/queue/jobWorker.js src/queue/redisHealth.js src/queue/resultStore.js src/queue/runtime.js tests/metrics.test.js tests/logger.test.js docs/cf-clearance-scraper-grafana-dashboard.json
git commit -m "feat: add distributed queue observability"
```

---

### Task 13: Add disposable Redis and multi-replica integration tests

**Files:**
- Create: `docker-compose.test.yml`
- Create: `tests/distributedQueue.integration.test.js`
- Create: `tests/multiReplica.integration.test.js`
- Create: `tests/fixtures/queueWorker.js`
- Create: `scripts/loadTest.js`
- Create: `tests/loadTest.test.js`
- Modify: `package.json`

- [ ] **Step 1: Add disposable Redis 6.2**

```yaml
services:
  redis-test:
    image: redis:6.2-alpine
    command: ["redis-server", "--save", "", "--appendonly", "no"]
    ports: ["16379:6379"]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 1s
      timeout: 1s
      retries: 30
```

- [ ] **Step 2: Write Redis round-trip tests**

Use DB 15 and a unique prefix. Verify real Queue/Worker/QueueEvents completion, encrypted stored values, result GETDEL, result TTL, cancellation, and stalled recovery after closing a worker mid-job. Configure the test Worker with a 100ms stalled interval so the suite does not wait for the production default.

- [ ] **Step 3: Write multi-replica tests**

Create runtimes `pod-a` and `pod-b`; pause A's worker; submit through A; assert B executes and A receives the result. Then create three runtimes at concurrency 6, execute 18 jobs, and assert no runtime exceeds six active jobs.

- [ ] **Step 4: Write a failing bounded-load scheduler test**

```js
const { runLoad } = require('../scripts/loadTest')

test('never exceeds configured concurrency', async () => {
    let active = 0, peak = 0, calls = 0
    await runLoad({
        concurrency: 18,
        totalRequests: 36,
        request: async () => {
            calls += 1
            active += 1
            peak = Math.max(peak, active)
            await new Promise(setImmediate)
            active -= 1
            return { status: 200, durationMs: 1 }
        },
    })
    expect(calls).toBe(36)
    expect(peak).toBe(18)
})
```

- [ ] **Step 5: Implement the load harness**

Export `runLoad({ concurrency, totalRequests, durationSeconds, request })`. The CLI reads `LOAD_ENDPOINT`, `LOAD_TARGET_URL`, `LOAD_MODE`, `LOAD_CONCURRENCY`, `LOAD_DURATION_SECONDS`, and optional `CLIENT_KEY`; it keeps exactly N workers busy, prints JSON status/latency counts, and exits nonzero on unexpected responses.

- [ ] **Step 6: Add the integration script**

```json
"test:integration": "RUN_REDIS_INTEGRATION=true REDIS_HOST=127.0.0.1 REDIS_PORT=16379 REDIS_DB=15 node --experimental-vm-modules ./node_modules/.bin/jest tests/distributedQueue.integration.test.js tests/multiReplica.integration.test.js --runInBand --detectOpenHandles"
```

Supply a fixed development-only 32-byte base64 key inside the test process.

- [ ] **Step 7: Run unit and real Redis tests**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/loadTest.test.js --runInBand
docker compose -f docker-compose.test.yml up -d --wait
npm run test:integration
docker compose -f docker-compose.test.yml down -v
```

- [ ] **Step 8: Commit**

```bash
git add docker-compose.test.yml package.json scripts/loadTest.js tests/loadTest.test.js tests/distributedQueue.integration.test.js tests/multiReplica.integration.test.js tests/fixtures/queueWorker.js
git commit -m "test: verify multi-replica queue execution"
```

---

### Task 14: Update the container and local documentation

**Files:**
- Modify: `Dockerfile`
- Modify: `docker-compose.yml`
- Modify: `tests/dockerfile.test.js`
- Modify: `README.md`

- [ ] **Step 1: Write failing Dockerfile assertions**

```js
expect(dockerfile).toContain('CMD ["node", "src/index.js"]')
expect(dockerfile).not.toContain('npm i -g pm2')
expect(dockerfile).not.toContain('pm2-runtime')
```

- [ ] **Step 2: Run and verify failure against current PM2 setup**

```bash
node --experimental-vm-modules ./node_modules/.bin/jest tests/dockerfile.test.js --runInBand
```

- [ ] **Step 3: Simplify the container process**

Remove the global PM2 install and set `CMD ["node", "src/index.js"]` so SIGTERM reaches LifecycleManager directly.

- [ ] **Step 4: Update local Compose**

Add Redis 6.2 with a health check; replace legacy env with all approved uppercase variables; use a documented local-only encryption key; depend on healthy Redis; retain Chromium `/dev/shm` configuration.

- [ ] **Step 5: Rewrite README production guidance**

Document combined API/Worker Pods, Redis DB 5, the environment table, timeout budget, capacity formula, probes, 429/503/504, at-least-once execution, and the three-replica recommendation. Remove legacy env examples.

- [ ] **Step 6: Verify tests and image build**

```bash
npm test
docker build -t cf-clearance-scraper:distributed-test .
```

- [ ] **Step 7: Commit**

```bash
git add Dockerfile docker-compose.yml README.md tests/dockerfile.test.js
git commit -m "docs: configure distributed container runtime"
```

---

### Task 15: Update production GitOps values and regression tests

**Repository:** `jobright-ai/kubernetes`

**Files:**
- Modify: `teams/crawler/prod-core/cf-clearance-scraper-prod.yaml`
- Modify: `test/crawler/test_cf_clearance_scraper_config.py`

- [ ] **Step 1: Create an isolated Kubernetes-repo worktree**

Use local `gh` to access the repository, then use `using-git-worktrees`. Work on branch `codex/cf-clearance-distributed-runtime`.

- [ ] **Step 2: Add failing Python tests**

```python
self.assertEqual(values["deployment"]["replicas"], 3)
self.assertEqual(values["deployment"]["strategy"], {
    "type": "RollingUpdate",
    "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1},
})
self.assertEqual(values["deployment"]["terminationGracePeriodSeconds"], 200)
self.assertEqual(values["autoscaling"]["enabled"], False)
self.assertEqual(values["pdb"]["maxUnavailable"], 1)
self.assertNotIn("minAvailable", values["pdb"])
```

Add assertions for every new env variable, absence of `browserLimit/timeOut/queueTimeout/PM2_HOME/authToken/clientKey`, three new probe paths, and 200-second Ingress timeouts.

- [ ] **Step 3: Run and verify current-config failures**

```bash
python -m unittest test/crawler/test_cf_clearance_scraper_config.py -v
```

- [ ] **Step 4: Update Helm values**

Set replicas 3, RollingUpdate 0/1, termination grace 200, autoscaling disabled, PDB maxUnavailable 1, hostname topology spread, new probes, and Ingress timeout 200. Keep approved resources and `/dev/shm`.

Replace legacy env with:

```yaml
REDIS_HOST: { value: "172.31.60.188" }
REDIS_PORT: { value: "6379" }
REDIS_DB: { value: "5" }
QUEUE_PREFIX: { value: "cfcs" }
QUEUE_NAME: { value: "cf-clearance-scraper-v1" }
WORKER_CONCURRENCY: { value: "6" }
QUEUE_MAX_WAITING: { value: "100" }
QUEUE_WAIT_TIMEOUT_MS: { value: "110000" }
BROWSER_TIMEOUT_MS: { value: "60000" }
REQUEST_DEADLINE_MS: { value: "175000" }
JOB_ATTEMPTS: { value: "2" }
JOB_BACKOFF_MS: { value: "1000" }
RESULT_TTL_SECONDS: { value: "60" }
MAX_RESULT_BYTES: { value: "10485760" }
RESULT_COMPRESSION: { value: "gzip" }
REDIS_MEMORY_REJECT_PERCENT: { value: "85" }
CLIENT_KEY:
  valueFrom:
    secretKeyRef: { name: cf-clearance-scraper-prod-secrets, key: CLIENT_KEY }
QUEUE_ENCRYPTION_KEY:
  valueFrom:
    secretKeyRef: { name: cf-clearance-scraper-prod-secrets, key: QUEUE_ENCRYPTION_KEY }
```

- [ ] **Step 5: Record the Secret prerequisite**

The namespace needs `Secret/cf-clearance-scraper-prod-secrets` with `CLIENT_KEY` and a freshly generated 32-byte base64 `QUEUE_ENCRYPTION_KEY`. Secret creation is an operator action requiring separate authorization; never commit the values. Do not merge the GitOps PR until the Secret is verified.

- [ ] **Step 6: Run focused and repository tests**

```bash
python -m unittest test/crawler/test_cf_clearance_scraper_config.py -v
python -m unittest discover -s test -p 'test_*.py' -v
```

Expected: both commands pass with zero failures.

- [ ] **Step 7: Commit separately**

```bash
git add teams/crawler/prod-core/cf-clearance-scraper-prod.yaml test/crawler/test_cf_clearance_scraper_config.py
git commit -m "feat: distribute cf clearance scraper workers"
```

Do not push, merge, create the Secret, dispatch a release, or sync Argo CD.

---

### Task 16: Run final verification and prepare rollout evidence

**Files:**
- Create: `docs/distributed-rollout-runbook.md`
- Modify when verified behavior requires it: `README.md`

- [ ] **Step 1: Run static checks**

```bash
rg -n 'process\.env\.(browserLimit|timeOut|queueTimeout|authToken|clientKey)|global\.(browser|timeOut|browserLimit|requestQueue)' src tests README.md
git diff --check
```

Expected: the first command has no production matches and diff check is clean.

- [ ] **Step 2: Run default and integration tests fresh**

```bash
npm test
docker compose -f docker-compose.test.yml up -d --wait
npm run test:integration
docker compose -f docker-compose.test.yml down -v
```

Expected: zero Jest failures and zero open-handle warnings.

- [ ] **Step 3: Build and smoke-test the local stack**

```bash
docker build -t cf-clearance-scraper:distributed-test .
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/startupz
curl -fsS http://127.0.0.1:3000/readyz
curl -fsS http://127.0.0.1:3000/livez
curl -fsS http://127.0.0.1:3000/metrics | rg 'cf_clearance_scraper_queue_waiting_jobs'
docker compose down -v
```

Expected: all probes return 200 and metrics include distributed queue gauges.

- [ ] **Step 4: Run external E2E only when authorized and reachable**

Load `.env` if present and run `npm run test:e2e`. Report external-target failures separately from unit/integration results.

- [ ] **Step 5: Run the gated 3 Pods × 6 concurrency acceptance test after deployment authorization**

After the three-Pod rollout is separately authorized and Ready, load `CLIENT_KEY` through the approved secret-handling path and run:

```bash
LOAD_ENDPOINT=https://cf-clearance-scraper.jobright-internal.com/cf-clearance-scraper \
LOAD_TARGET_URL=https://example.com \
LOAD_MODE=source \
LOAD_CONCURRENCY=18 \
LOAD_DURATION_SECONDS=1800 \
node scripts/loadTest.js
```

Expected: 30 minutes complete without unexpected HTTP statuses, Pod restarts, OOMKills, browser-context growth, or sustained queue growth. Record per-Pod active jobs and memory evidence.

- [ ] **Step 6: Write the rollout runbook**

Include Secret preflight, Redis memory/eviction checks, release tag workflow, GitOps PR order, rollout status, three-Pod readiness, cross-Pod request/job correlation, Prometheus queries, a 30-minute 18-concurrency load test, rollback triggers, and rollback commands for `crawler-prod/cf-clearance-scraper-prod`.

- [ ] **Step 7: Verify both repository diffs and commit the runbook**

```bash
git add docs/distributed-rollout-runbook.md README.md
git commit -m "docs: add distributed rollout runbook"
```

- [ ] **Step 8: Stop before publication or deployment**

Present verified test/build evidence, application commits, GitOps commit, Secret prerequisite status, and remaining release actions. Wait for explicit authorization before push, PR creation, release workflow dispatch, Secret creation, or Argo CD sync.
