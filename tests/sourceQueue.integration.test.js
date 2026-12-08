const http = require('node:http')
const crypto = require('node:crypto')
const IORedis = require('ioredis')
const { Queue } = require('bullmq')
const request = require('supertest')
const { loadConfig } = require('../src/config')
const { createApp } = require('../src/app')
const { createQueueRuntime } = require('../src/queue/runtime')
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') })

const enabled = process.env.RUN_REDIS_INTEGRATION === 'true' && process.env.RUN_SOURCE_BROWSER_INTEGRATION === 'true'
const integration = enabled ? describe : describe.skip

integration('HTTP -> Redis -> real Camoufox -> encrypted result -> HTTP', () => {
    let site, origin, runtime, app, redis, queue, config
    const lines = []
    beforeAll(async () => {
        if (process.env.REDIS_HOST !== '127.0.0.1' || process.env.REDIS_DB !== '15'
            || Number(process.env.REDIS_PORT) < 1024 || Number(process.env.REDIS_PORT) === 6379) {
            throw new Error('Only isolated loopback Redis on a non-default port and DB 15 is allowed')
        }
        const prefix = `cf-source-e2e-${crypto.randomUUID()}`
        config = loadConfig({ REDIS_HOST: process.env.REDIS_HOST, REDIS_PORT: process.env.REDIS_PORT,
            REDIS_DB: '15', QUEUE_PREFIX: prefix, QUEUE_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
            QUEUE_WAIT_TIMEOUT_MS: '5000', BROWSER_TIMEOUT_MS: '5000', BROWSER_CLEANUP_TIMEOUT_MS: '2000',
            REQUEST_DEADLINE_MS: '15000', SOURCE_REQUEST_DEADLINE_MS: '15000', SOURCE_QUEUE_WAIT_TIMEOUT_MS: '5000',
            JOB_ATTEMPTS: '3', WORKER_CONCURRENCY: '1' })
        class BoundedRedis extends IORedis {
            constructor(options) { super({ ...options, connectTimeout: 2000 }) }
        }
        redis = new BoundedRedis({ ...config.redis, maxRetriesPerRequest: 1 })
        queue = new Queue(`${config.queue.name}-source`, { prefix, connection: redis })
        runtime = createQueueRuntime({ config, Redis: BoundedRedis,
            logger: require('../src/module/logger').createLogger({ writer: line => lines.push(JSON.parse(line)) }) })
        await runtime.start()
        // Runtime readiness also serves the VM path while Firefox is starting.
        const browserReadyAt = Date.now() + 20000
        while (!runtime.snapshot().browserReady || !runtime.snapshot().workerReady) {
            if (Date.now() > browserReadyAt) throw new Error('Camoufox did not become ready within 20 seconds')
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        site = http.createServer((req, res) => {
            if (req.url === '/redirect') {
                res.writeHead(301, { location: '/410' }); res.end(); return
            }
            if (req.url === '/challenge') {
                res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' })
                res.end('<title>Just a moment...</title><div id="challenge-form">Please wait</div>'); return
            }
            const status = /^\/(200|404|410)$/.test(req.url) ? Number(req.url.slice(1)) : 404
            res.writeHead(status, { 'content-type': 'text/html' })
            res.end('<html><body>Target content</body></html>')
        })
        site.headersTimeout = site.requestTimeout = 5000
        await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
        origin = `http://127.0.0.1:${site.address().port}`
        app = createApp({ config, producer: runtime.producer, health: {}, metrics: {} })
        expect(runtime.isReady()).toBe(true)
    }, 40000)

    afterAll(async () => {
        try { await runtime?.close() } finally {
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
        }
    }, 15000)

    test.each([['/200', 200], ['/404', 404], ['/410', 410], ['/redirect', 410]])('captures %s through the complete queue path', async (target, status) => {
        const result = await request(app).post('/cf-clearance-scraper')
            .send({ mode: 'source', url: origin + target }).timeout({ response: 15500, deadline: 16000 })
        expect(result.status).toBe(status)
        expect(result.body).toMatchObject({ code: status, status, finalUrl: `${origin}/${status}` })
        expect(result.body.source).toContain('Target content')
        const job = await queue.getJob(result.headers['x-request-id'])
        expect(job.opts.attempts).toBe(1)
        expect(await redis.get(`${config.queue.prefix}:result:${job.id}`)).toBeNull()
    }, 17000)

    test('preserves challenge failure classification and runs only one attempt', async () => {
        const result = await request(app).post('/cf-clearance-scraper')
            .send({ mode: 'source', url: origin + '/challenge' }).timeout({ response: 15500, deadline: 16000 })
        expect(result.status).toBe(504)
        expect(result.body).toMatchObject({ errorCode: 'SOURCE_CHALLENGE_TIMEOUT', retryable: false })
        expect(result.body).not.toHaveProperty('source')
        const id = result.headers['x-request-id']
        const job = await queue.getJob(id)
        expect(job.attemptsMade).toBe(1)
        expect(lines.filter(line => line.event === 'worker_job_started' && line.jobId === id)).toHaveLength(1)
        expect(lines).toContainEqual(expect.objectContaining({ event: 'source_navigation_finished', jobId: id,
            challenge: 'cf-mitigated', statusCode: 403, errorCode: 'SOURCE_CHALLENGE_TIMEOUT', solverChecks: expect.any(Number) }))
    }, 17000)
})
