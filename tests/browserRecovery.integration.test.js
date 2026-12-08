const http = require('node:http')
const crypto = require('node:crypto')
const { readFileSync } = require('node:fs')
const IORedis = require('ioredis')
const { Queue } = require('bullmq')
const request = require('supertest')
const { loadConfig } = require('../src/config')
const { createApp } = require('../src/app')
const { createQueueRuntime } = require('../src/queue/runtime')
const { connectBrowser } = require('../src/module/browserConnection')
const { createBrowserManager } = require('../src/module/browserManager')
const { createLogger } = require('../src/module/logger')
const { createRequestMetrics } = require('../src/module/requestMetrics')
require('dotenv').config()

const enabled = process.env.RUN_REDIS_INTEGRATION === 'true'
    && process.env.RUN_SOURCE_BROWSER_INTEGRATION === 'true'
const integration = enabled ? describe : describe.skip
const memoryEvents = () => Object.fromEntries(
    readFileSync('/sys/fs/cgroup/memory.events', 'utf8').trim().split('\n')
        .map(line => { const [name, count] = line.split(' '); return [name, Number(count)] }),
)

integration('browser recovery through HTTP, isolated Redis and real Camoufox', () => {
    let site, origin, runtime, app, redis, queue, config, manager, metrics
    let peakContexts = 0
    const events = []
    const terminalRecovery = jest.fn()
    const hits = new Map()
    const waitFor = async condition => {
        const deadline = Date.now() + 15000
        while (!await condition()) {
            if (Date.now() >= deadline) throw new Error('Recovery did not finish within 15 seconds')
            await new Promise(resolve => setTimeout(resolve, 50))
        }
    }
    const submit = (mode, path) => request(app).post('/cf-clearance-scraper')
        .send({ mode, url: origin + path })
        .timeout({ response: 45000, deadline: 46000 })

    beforeAll(async () => {
        if (process.env.REDIS_HOST !== '127.0.0.1' || process.env.REDIS_DB !== '15'
            || Number(process.env.REDIS_PORT) < 1024 || Number(process.env.REDIS_PORT) === 6379) {
            throw new Error('Recovery tests require isolated loopback Redis, non-default port and DB 15')
        }
        const limit = Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8'))
        if (limit !== 2 * 1024 ** 3) throw new Error('Recovery tests require a container limited to 2 GiB')
        site = http.createServer((req, res) => {
            const count = (hits.get(req.url) || 0) + 1
            hits.set(req.url, count)
            if (req.url.startsWith('/memory/') && count === 1) {
                res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' })
                // Grow Firefox memory gradually so the cgroup watchdog must act
                // while all six jobs are running, before their request deadlines.
                res.end(`<title>Just a moment...</title><script>
                    const retained = [];
                    setInterval(() => {
                        const bytes = new Uint8Array(4 * 1024 * 1024);
                        for (let n = 0; n < bytes.length; n += 4096) bytes[n] = 1;
                        retained.push(bytes);
                    }, 100);
                </script>`)
                return
            }
            const status = req.url.startsWith('/status/404') ? 404
                : req.url.startsWith('/status/410') ? 410 : 200
            res.writeHead(status, { 'content-type': 'text/html', 'set-cookie': 'fixture=recovered; Path=/' })
            res.end(`<body>recovery-fixture ${req.url}</body>`)
        })
        site.headersTimeout = site.requestTimeout = 5000
        await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
        origin = `http://127.0.0.1:${site.address().port}`
        config = loadConfig({
            REDIS_HOST: process.env.REDIS_HOST, REDIS_PORT: process.env.REDIS_PORT, REDIS_DB: '15',
            QUEUE_PREFIX: `cf-recovery-${crypto.randomUUID()}`,
            QUEUE_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
            WORKER_CONCURRENCY: '6', JOB_ATTEMPTS: '2', JOB_BACKOFF_MS: '100',
            QUEUE_WAIT_TIMEOUT_MS: '15000', BROWSER_TIMEOUT_MS: '20000',
            BROWSER_CLEANUP_TIMEOUT_MS: '2000', REQUEST_DEADLINE_MS: '40000',
            SOURCE_REQUEST_DEADLINE_MS: '40000', SOURCE_QUEUE_WAIT_TIMEOUT_MS: '15000',
        })
        class BoundedRedis extends IORedis {
            constructor(options) { super({ ...options, connectTimeout: 2000, commandTimeout: 15000 }) }
        }
        redis = new BoundedRedis({ ...config.redis, maxRetriesPerRequest: 1 })
        queue = new Queue(config.queue.name, { prefix: config.queue.prefix, connection: redis })
        metrics = createRequestMetrics()
        runtime = createQueueRuntime({
            config, Redis: BoundedRedis, metrics,
            onUnrecoverableRecycle: terminalRecovery,
            logger: createLogger({ writer: line => {
                const event = JSON.parse(line)
                if (event.event?.startsWith('browser_') || event.level === 'error') events.push(event)
            } }),
            createBrowserManager: options => (manager = createBrowserManager(options)),
            connect: async options => {
                const result = await connectBrowser(options)
                const newContext = result.browser.newContext.bind(result.browser)
                result.browser.newContext = async (...args) => {
                    const context = await newContext(...args)
                    // All network traffic stays inside the test network namespace.
                    await context.route('https://httpbin.org/get', route => route.fulfill({
                        contentType: 'application/json',
                        body: JSON.stringify({ headers: { 'Accept-Language': 'en-US' } }),
                    }))
                    peakContexts = Math.max(peakContexts, result.browser.contexts().length)
                    return context
                }
                return result
            },
        })
        await runtime.start()
        await waitFor(() => manager.isReady())
        app = createApp({ config, producer: runtime.producer, health: {}, metrics })
    }, 45000)

    afterAll(async () => {
        await runtime?.close()
        await queue?.close()
        if (redis) {
            let cursor = '0'
            do {
                const [next, keys] = await redis.scan(cursor, 'MATCH', `${config.queue.prefix}:*`, 'COUNT', 100)
                cursor = next
                if (keys.length) await redis.del(...keys)
            } while (cursor !== '0')
            await redis.quit()
        }
        site?.closeAllConnections()
        if (site) await new Promise(resolve => site.close(resolve))
    }, 20000)

    test('recycles Firefox under memory pressure, retries active jobs and returns successful HTTP results', async () => {
        const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => (
            submit('waf-session', `/memory/${index}`)
        )))
        if (responses.some(response => response.status !== 200)) console.log(JSON.stringify({
            event: 'memory_recovery_failure',
            responses: responses.map(response => ({ status: response.status, errorCode: response.body.errorCode })),
            recentEvents: events.slice(-20), memoryEvents: memoryEvents(),
        }))
        for (const response of responses) {
            expect(response.status).toBe(200)
            expect(response.body.cookies).toEqual(expect.arrayContaining([
                expect.objectContaining({ name: 'fixture', value: 'recovered' }),
            ]))
        }
        expect(peakContexts).toBe(6)
        expect(events).toContainEqual(expect.objectContaining({ event: 'browser_memory_pressure' }))
        expect(terminalRecovery).not.toHaveBeenCalled()
        expect(memoryEvents().oom_kill).toBe(0)
        await waitFor(async () => (await manager.snapshot()).browserPendingOperations === 0)
        const text = await metrics.render()
        expect(text).toMatch(/browser_recycles_total\{reason="container_memory",outcome="success"\} [1-9]/u)
        console.log(JSON.stringify({
            event: 'memory_recovery_verified', concurrency: 6,
            memoryPeakBytes: Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8')),
            containerLimitBytes: Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8')),
            memoryEvents: memoryEvents(),
            browser: await manager.snapshot(),
        }))
    }, 60000)

    test('retires an orphaned operation after native browser closure and continues serving HTTP', async () => {
        const generation = (await manager.snapshot()).browserGeneration
        manager.trackPendingOperation(new Promise(() => {}))
        manager.requestRecycle('cleanup_timeout')
        await waitFor(async () => {
            const snapshot = await manager.snapshot()
            return snapshot.browserReady && snapshot.browserGeneration > generation
                && snapshot.browserPendingOperations === 0
        })
        expect(events).toContainEqual(expect.objectContaining({ event: 'browser_operations_retired' }))
        const response = await submit('source', '/ok')
        expect(response.status).toBe(200)
        expect(response.body.source).toContain('recovery-fixture /ok')
        expect(response.body.finalUrl).toBe(origin + '/ok')
        expect(terminalRecovery).not.toHaveBeenCalled()
    }, 45000)

    const soak = process.env.RUN_BROWSER_RECOVERY_SOAK === 'true' ? test : test.skip
    soak('keeps six concurrent requests healthy through sustained browser recycling', async () => {
        const durationMs = 600000
        const startedAt = Date.now()
        let issued = 0
        let completed = 0
        let failed = 0
        let wafRequests = 0
        const errors = []
        async function worker() {
            while (Date.now() - startedAt < durationMs && issued < 10000) {
                const id = issued++
                const status = [200, 404, 410][id % 3]
                const waf = id % 4 === 0
                if (waf) wafRequests++
                const path = waf ? `/session/${id}` : `/status/${status}?id=${id}`
                try {
                    const response = await submit(waf ? 'waf-session' : 'source', path)
                    const valid = waf
                        ? response.status === 200 && response.body.cookies?.some(cookie => cookie.name === 'fixture' && cookie.value === 'recovered')
                        : response.status === status && response.body.source?.includes(`recovery-fixture ${path}`)
                    if (!valid) {
                        throw new Error(`Unexpected response ${response.status} for event ${id}`)
                    }
                } catch (error) {
                    failed++
                    if (errors.length < 10) errors.push(error.message)
                }
                completed++
                if (completed % 100 === 0) console.log(JSON.stringify({ event: 'soak_progress', completed, failed }))
            }
        }
        await Promise.all(Array.from({ length: 6 }, () => worker()))
        await waitFor(async () => {
            const snapshot = await manager.snapshot()
            return snapshot.browserReady && !snapshot.browserRecycleInProgress && snapshot.browserContexts === 0
        })
        const summary = {
            event: 'soak_summary', elapsedMs: Date.now() - startedAt,
            issued, completed, failed, wafRequests, errors, browser: await manager.snapshot(),
            memoryPeakBytes: Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8')),
            memoryEvents: memoryEvents(),
            terminalRecoveryCalls: terminalRecovery.mock.calls.length,
        }
        console.log(JSON.stringify(summary))
        expect(completed).toBe(issued)
        expect(failed).toBe(0)
        expect(summary.elapsedMs).toBeGreaterThanOrEqual(durationMs)
        expect(summary.browser.browserPendingOperations).toBe(0)
        expect(summary.memoryEvents.oom_kill).toBe(0)
        expect(terminalRecovery).not.toHaveBeenCalled()
    }, 680000)
})
