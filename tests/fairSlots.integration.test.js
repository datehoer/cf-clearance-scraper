const crypto = require('node:crypto')
const IORedis = require('ioredis')
const { Queue, QueueEvents, Worker } = require('bullmq')
const { createFairWorker } = require('../src/queue/fairWorker')
const { createPayloadCodec } = require('../src/queue/payloadCodec')
const { createJobProducer } = require('../src/queue/jobProducer')
const { createResultStore } = require('../src/queue/resultStore')
const { loadConfig } = require('../src/config')
const { createQueueRuntime } = require('../src/queue/runtime')
require('dotenv').config()

const enabled = process.env.RUN_REDIS_INTEGRATION === 'true'
const integration = enabled ? describe : describe.skip
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate) {
    const end = Date.now() + 5000
    while (!await predicate()) {
        if (Date.now() > end) throw new Error('Timed out waiting for queue barrier')
        await sleep(10)
    }
}

integration('shared browser capacity with source and token backlogs', () => {
    let runtime, redis, config, ready, release, submissions, starts, enqueued, peak, active, onExecute, queues
    beforeEach(async () => {
        if (process.env.REDIS_HOST !== '127.0.0.1' || process.env.REDIS_DB !== '15'
            || Number(process.env.REDIS_PORT) < 1024 || Number(process.env.REDIS_PORT) === 6379) {
            throw new Error('Fair-slot tests require isolated loopback Redis, non-default port and DB 15')
        }
        config = loadConfig({ REDIS_HOST: process.env.REDIS_HOST, REDIS_PORT: process.env.REDIS_PORT,
            REDIS_DB: '15', QUEUE_PREFIX: `cfcs-fair-${crypto.randomUUID()}`,
            QUEUE_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), WORKER_CONCURRENCY: '6',
            QUEUE_WAIT_TIMEOUT_MS: '10000', SOURCE_QUEUE_WAIT_TIMEOUT_MS: '10000',
            BROWSER_TIMEOUT_MS: '1000', REQUEST_DEADLINE_MS: '15000', SOURCE_REQUEST_DEADLINE_MS: '15000' })
        class BoundedRedis extends IORedis {
            constructor(options) { super({ ...options, connectTimeout: 2000, commandTimeout: 5000 }) }
        }
        redis = new BoundedRedis({ ...config.redis, maxRetriesPerRequest: 1 })
        const listeners = new Set()
        let browserReady = false
        ready = () => { browserReady = true; for (const listener of listeners) listener(true) }
        const gate = new Promise(resolve => { release = resolve })
        submissions = []; starts = []; enqueued = 0; peak = 0; active = 0; onExecute = null; queues = []
        runtime = createQueueRuntime({ config, Redis: BoundedRedis, launchOptions: {},
            Queue: class extends Queue { constructor(...args) { super(...args); queues.push(this) } },
            createFairWorker: options => createFairWorker({ ...options, lockDuration: 240,
                stalledInterval: 80, pollIntervalMs: 20 }),
            createBrowserManager: () => ({ async start() {}, isReady: () => browserReady,
                onReadyChange(listener) { listeners.add(listener); return () => listeners.delete(listener) },
                async close() {} }),
            createJobExecutor: () => ({ async execute(data, lifecycle) {
                active++; peak = Math.max(peak, active); starts.push(data.mode)
                try {
                    if (onExecute) return await onExecute(data, lifecycle)
                    await gate
                    return { code: 200, marker: data.marker }
                } finally { active-- }
            } }),
            logger: { error() {}, info(row) { if (row.event === 'job_enqueued') enqueued++ } },
        })
        await runtime.start()
    })
    afterEach(async () => {
        release?.()
        await Promise.allSettled(submissions || [])
        await runtime?.close()
        if (redis) {
            let cursor = '0'
            do {
                const [next, keys] = await redis.scan(cursor, 'MATCH', `${config.queue.prefix}:*`, 'COUNT', 100)
                cursor = next
                if (keys.length) await redis.del(...keys)
            } while (cursor !== '0')
            await redis.quit()
        }
    }, 20000)
    function submit(mode, count) {
        for (let i = 0; i < count; i++) {
            const submission = runtime.producer.submit({ mode, marker: `${mode}-${i}` })
            submission.catch(() => {})
            submissions.push(submission)
        }
    }

    test('starts five tokens and one source even when sources were enqueued first', async () => {
        submit('source', 12)
        await until(() => enqueued === 12)
        submit('turnstile-min', 12)
        await until(() => enqueued === 24)
        ready()
        await until(() => starts.length === 6)
        expect(starts.filter(mode => mode === 'turnstile-min')).toHaveLength(5)
        expect(starts.filter(mode => mode === 'source')).toHaveLength(1)
        release()
        expect(await Promise.all(submissions)).toHaveLength(24)
        expect(peak).toBe(6)
    }, 20000)

    test.each(['source', 'turnstile-min'])('lends all six slots to %s when the other queue is empty', async mode => {
        submit(mode, 12)
        await until(() => enqueued === 12)
        ready()
        await until(() => starts.length === 6)
        expect(active).toBe(6)
        release()
        expect(await Promise.all(submissions)).toHaveLength(12)
        expect(peak).toBe(6)
    }, 20000)

    test.each(['source', 'turnstile-min'])('reclaims borrowed %s slots as running jobs finish', async borrowed => {
        const other = borrowed === 'source' ? 'turnstile-min' : 'source'
        const running = new Map()
        onExecute = async data => {
            await new Promise(resolve => running.set(data.marker, resolve))
            running.delete(data.marker)
            return { code: 200, marker: data.marker }
        }
        const releaseDefault = release
        release = () => { releaseDefault(); for (const resolve of running.values()) resolve() }
        submit(borrowed, 12)
        await until(() => enqueued === 12)
        ready()
        await until(() => active === 6)
        submit(other, 6)
        await until(() => enqueued === 18)
        const reclaimed = other === 'source' ? 1 : 5
        for (let i = 0; i < reclaimed; i++) {
            const key = [...running.keys()].find(key => key.startsWith(borrowed))
            running.get(key)()
            await until(() => starts.filter(mode => mode === other).length === i + 1)
        }
        expect(active).toBe(6)
        expect(peak).toBe(6)
        onExecute = async data => ({ code: 200, marker: data.marker })
        release()
        expect(await Promise.all(submissions)).toHaveLength(18)
    }, 20000)

    test('promotes delayed token retries when no other job is waiting', async () => {
        let attempts = 0
        onExecute = async () => {
            if (++attempts === 1) throw new Error('transient fixture failure')
            return { code: 200, marker: 'retried' }
        }
        const submission = runtime.producer.submit({ mode: 'turnstile-min' })
        submission.catch(() => {}); submissions.push(submission)
        ready()
        expect(await submission).toEqual({ code: 200, marker: 'retried' })
        expect(attempts).toBe(2)
    })

    test('a long job retains its lock without duplicate execution under stalled checks', async () => {
        submit('source', 1)
        ready()
        await until(() => active === 1)
        await sleep(750) // Longer than three shortened lock leases.
        const [task] = await queues[1].getActive()
        expect(task.attemptsStarted).toBe(1)
        expect(starts).toEqual(['source'])
        expect(await redis.pttl(`${config.queue.prefix}:${config.queue.name}-source:${task.id}:lock`)).toBeGreaterThan(0)
        release()
        await Promise.all(submissions)
    })

    test('returns a terminal budget error through Redis without scheduling an unaffordable retry', async () => {
        onExecute = async () => {
            throw Object.assign(new Error('BROWSER_TIMEOUT'), { code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true })
        }
        submit('turnstile-min', 1)
        await until(() => enqueued === 1)
        const [job] = await queues[0].getWaiting(0, 0)
        await job.updateData({ ...job.data, deadlineAt: Date.now() + 11000 })
        ready()
        await expect(submissions[0]).rejects.toMatchObject({
            code: 'RETRY_BUDGET_EXHAUSTED', statusCode: 504, retryable: false,
        })
        expect((await queues[0].getJob(job.id)).attemptsMade).toBe(1)
        expect(await queues[0].getDelayedCount()).toBe(0)
        expect(starts).toEqual(['turnstile-min'])
    })

    test('rechecks a delayed retry before calling the browser executor', async () => {
        onExecute = async (_data, { jobId }) => {
            const job = await queues[0].getJob(jobId)
            // Emulate a deadline consumed while the retry is delayed. The current
            // attempt retains its original deadline; the next claim reads this one.
            await job.updateData({ ...job.data, deadlineAt: Date.now() + 9000 })
            throw Object.assign(new Error('BROWSER_TIMEOUT'), { code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true })
        }
        submit('turnstile-min', 1)
        await until(() => enqueued === 1)
        ready()
        await expect(submissions[0]).rejects.toMatchObject({ code: 'RETRY_BUDGET_EXHAUSTED', retryable: false })
        expect(starts).toEqual(['turnstile-min'])
    })

    test('removes an aborted waiting source and lets the live token run', async () => {
        const controller = new AbortController()
        const cancelled = runtime.producer.submit({ mode: 'source' }, { signal: controller.signal })
        cancelled.catch(() => {}); submissions.push(cancelled)
        await until(() => enqueued === 1)
        controller.abort()
        await expect(cancelled).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
        await until(async () => await queues[1].getWaitingCount() === 0)
        submit('turnstile-min', 1)
        ready(); release()
        await submissions[1]
        expect(starts).toEqual(['turnstile-min'])
    })

    test('recovers a claimed source after its previous worker disappears', async () => {
        submit('source', 1)
        await until(() => enqueued === 1)
        const abandoned = new Worker(`${config.queue.name}-source`, null, {
            connection: { ...config.redis, connectTimeout: 2000, maxRetriesPerRequest: null },
            prefix: config.queue.prefix, autorun: false, lockDuration: 150,
        })
        abandoned.on('error', () => {})
        const claimed = await abandoned.getNextJob('crashed-owner', { block: false })
        expect(claimed).toBeDefined()
        await abandoned.close(true)
        ready(); release()
        expect(await submissions[0]).toMatchObject({ code: 200 })
        expect(starts).toEqual(['source'])
        const recovered = await queues[1].getJob(claimed.id)
        expect(recovered.attemptsStarted).toBe(2)
    })

    test('drains an encrypted legacy source from the original mixed queue', async () => {
        const codec = createPayloadCodec({ key: config.encryptionKey, maxResultBytes: config.result.maxBytes })
        const events = new QueueEvents(config.queue.name, {
            connection: { ...config.redis, connectTimeout: 2000 }, prefix: config.queue.prefix, blockingTimeout: 1000,
        })
        const producer = createJobProducer({ queue: queues[0], queueEvents: events,
            redis, redisHealth: { isAccepting: () => true }, codec,
            resultStore: createResultStore({ redis, codec, prefix: config.queue.prefix, ttlSeconds: 10 }),
            prefix: config.queue.prefix, maxWaiting: 100, queueWaitTimeoutMs: 5000,
            requestDeadlineMs: 10000, sourceRequestDeadlineMs: 10000, sourceQueueWaitTimeoutMs: 5000,
            attempts: 1, backoffMs: 10,
        })
        ready(); release()
        try {
            const result = producer.submit({ mode: 'source', marker: 'legacy' })
            submissions.push(result)
            expect(await result).toEqual({ code: 200, marker: 'legacy' })
            expect(await queues[0].getCompletedCount()).toBe(1)
        } finally { await events.close() }
    })

})
