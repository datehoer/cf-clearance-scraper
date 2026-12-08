const crypto = require('node:crypto')
const path = require('node:path')
const { fork } = require('node:child_process')

const IORedis = require('ioredis')
const { Queue, QueueEvents, Worker } = require('bullmq')

const { createJobProcessor } = require('../src/queue/jobWorker')
const { createPayloadCodec } = require('../src/queue/payloadCodec')
const { createResultStore } = require('../src/queue/resultStore')
const { createRequestMetrics } = require('../src/module/requestMetrics')

const RUN_INTEGRATION = process.env.RUN_REDIS_INTEGRATION === 'true'
const integrationTest = RUN_INTEGRATION ? test : test.skip
const TEST_KEY = Buffer.alloc(32, 19)

function safeRedisConfig(env) {
    const host = env.REDIS_HOST
    const port = Number(env.REDIS_PORT)
    const db = Number(env.REDIS_DB)
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
        throw new Error('Redis integration tests require a loopback REDIS_HOST')
    }
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 6379) {
        throw new Error('Redis integration tests require a non-default REDIS_PORT')
    }
    if (db !== 15) {
        throw new Error('Redis integration tests require REDIS_DB=15')
    }
    return { host, port, db }
}

const redisConfig = RUN_INTEGRATION ? safeRedisConfig(process.env) : null

function uniqueIdentity(label) {
    const suffix = crypto.randomUUID().replaceAll('-', '')
    return {
        queueName: `${label}-${suffix}`,
        prefix: `cfcs-it-${suffix}`,
    }
}

function createRedis({ worker = false } = {}) {
    const redis = new IORedis({
        ...redisConfig,
        maxRetriesPerRequest: worker ? null : 1,
        enableOfflineQueue: worker ? true : false,
        lazyConnect: true,
    })
    redis.on('error', () => {})
    return redis
}

async function connectRedis(redis) {
    await redis.connect()
    await redis.ping()
    return redis
}

async function openRedisPair() {
    const producerRedis = createRedis()
    const workerRedis = createRedis({ worker: true })
    try {
        await Promise.all([connectRedis(producerRedis), connectRedis(workerRedis)])
        return { producerRedis, workerRedis }
    } catch (error) {
        producerRedis.disconnect()
        workerRedis.disconnect()
        throw error
    }
}

async function deletePrefix(redis, prefix) {
    let cursor = '0'
    do {
        const [nextCursor, keys] = await redis.scan(
            cursor,
            'MATCH',
            `${prefix}:*`,
            'COUNT',
            100,
        )
        cursor = nextCursor
        if (keys.length > 0) await redis.del(...keys)
    } while (cursor !== '0')
}

async function closeAll(resources) {
    let firstError = null
    for (const resource of resources) {
        if (!resource) continue
        try {
            await resource.close?.()
        } catch (error) {
            firstError ||= error
        }
    }
    return firstError
}

async function cleanupTestResources({ resources, producerRedis, workerRedis, prefix }) {
    let firstError = await closeAll(resources)
    try {
        await deletePrefix(producerRedis, prefix)
    } catch (error) {
        firstError ||= error
    }

    const quitOutcomes = await Promise.allSettled([
        producerRedis.quit(),
        workerRedis.quit(),
    ])
    for (const [index, outcome] of quitOutcomes.entries()) {
        if (outcome.status === 'fulfilled') continue
        firstError ||= outcome.reason
        const redis = [producerRedis, workerRedis][index]
        redis.disconnect()
    }
    if (firstError) throw firstError
}

function waitForChildMessage(child, expectedType, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error(`Timed out waiting for child ${expectedType}`))
        }, timeoutMs)
        const onMessage = message => {
            if (message?.type === 'startup-error') {
                cleanup()
                reject(new Error('Fixture worker failed to start'))
                return
            }
            if (message?.type !== expectedType) return
            cleanup()
            resolve(message)
        }
        const onExit = (code, signal) => {
            cleanup()
            reject(new Error(`Fixture worker exited before ${expectedType}: ${code ?? signal}`))
        }
        function cleanup() {
            clearTimeout(timer)
            child.removeListener('message', onMessage)
            child.removeListener('exit', onExit)
        }
        child.on('message', onMessage)
        child.once('exit', onExit)
    })
}

async function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.removeListener('exit', onExit)
            reject(new Error('Fixture worker did not exit after SIGKILL'))
        }, 2000)
        const onExit = () => {
            clearTimeout(timer)
            resolve()
        }
        child.once('exit', onExit)
        child.kill('SIGKILL')
    })
}

jest.setTimeout(20000)

integrationTest('completes through QueueEvents while Redis stores only encrypted payloads and one-shot results', async () => {
    const { queueName, prefix } = uniqueIdentity('roundtrip')
    const { producerRedis, workerRedis } = await openRedisPair()
    const codec = createPayloadCodec({ key: TEST_KEY, maxResultBytes: 1024 * 1024 })
    const resultStore = createResultStore({ redis: producerRedis, codec, prefix, ttlSeconds: 5 })
    const queue = new Queue(queueName, { connection: producerRedis, prefix })
    const queueEvents = new QueueEvents(queueName, { connection: workerRedis, prefix })
    const worker = new Worker(queueName, async job => {
        const payload = await codec.decodePayload(job.data.payload)
        const result = { value: `plaintext-result-${payload.secret}` }
        await resultStore.put(job.id, result)
        return { resultKey: `${prefix}:result:${job.id}` }
    }, { connection: workerRedis, prefix })
    worker.on('error', () => {})
    queueEvents.on('error', () => {})

    try {
        await Promise.all([
            queue.waitUntilReady(),
            queueEvents.waitUntilReady(),
            worker.waitUntilReady(),
        ])
        const plaintextSecret = 'plaintext-payload-secret'
        const payload = await codec.encodePayload({ secret: plaintextSecret })
        const job = await queue.add('roundtrip', {
            payload,
            createdAt: Date.now(),
            deadlineAt: Date.now() + 10000,
        }, { removeOnComplete: false })

        await expect(job.waitUntilFinished(queueEvents, 5000)).resolves.toEqual({
            resultKey: `${prefix}:result:${job.id}`,
        })

        const rawJob = await producerRedis.hgetall(`${prefix}:${queueName}:${job.id}`)
        const rawResult = await producerRedis.get(`${prefix}:result:${job.id}`)
        expect(JSON.stringify(rawJob)).not.toContain(plaintextSecret)
        expect(rawResult).not.toContain('plaintext-result-plaintext-payload-secret')
        await expect(resultStore.take(job.id)).resolves.toEqual({
            value: 'plaintext-result-plaintext-payload-secret',
        })
        await expect(resultStore.take(job.id)).resolves.toBeNull()

        await resultStore.put('ttl-result', { ok: true })
        const ttlMs = await producerRedis.pttl(`${prefix}:result:ttl-result`)
        expect(ttlMs).toBeGreaterThan(0)
        expect(ttlMs).toBeLessThanOrEqual(5000)
    } finally {
        await cleanupTestResources({
            resources: [worker, queueEvents, queue],
            producerRedis,
            workerRedis,
            prefix,
        })
    }
})

integrationTest('retains original enqueue age across a real BullMQ retry and backoff', async () => {
    const { queueName, prefix } = uniqueIdentity('retry-age')
    const { producerRedis, workerRedis } = await openRedisPair()
    const codec = createPayloadCodec({ key: TEST_KEY, maxResultBytes: 1024 * 1024 })
    const resultStore = createResultStore({ redis: producerRedis, codec, prefix, ttlSeconds: 5 })
    const metrics = createRequestMetrics()
    const starts = [], createdTimes = []
    const recordStart = metrics.jobStarted
    metrics.jobStarted = details => { starts.push(details); recordStart(details) }
    let executions = 0
    const executor = { execute: async () => {
        if (++executions === 1) {
            await new Promise(resolve => setTimeout(resolve, 50))
            throw Object.assign(new Error('BROWSER_TIMEOUT'), {
                code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true,
            })
        }
        return { token: 'fixture-token', code: 200 }
    } }
    const processor = createJobProcessor({ codec, executor, resultStore, redis: workerRedis,
        prefix, clock: { now: Date.now }, cancelPollMs: 20, browserTimeoutMs: 1000,
        browserCleanupTimeoutMs: 100, backoffMs: 100, metrics })
    const queue = new Queue(queueName, { connection: producerRedis, prefix })
    const queueEvents = new QueueEvents(queueName, { connection: workerRedis, prefix })
    const worker = new Worker(queueName, job => {
        createdTimes.push(job.data.createdAt)
        return processor(job)
    }, { connection: workerRedis, prefix, concurrency: 1 })
    worker.on('error', () => {})
    queueEvents.on('error', () => {})
    try {
        await Promise.all([queueEvents.waitUntilReady(), worker.waitUntilReady()])
        const createdAt = Date.now() - 100
        const job = await queue.add('retry-age', {
            payload: await codec.encodePayload({ mode: 'turnstile-min' }),
            createdAt, deadlineAt: Date.now() + 10000, requestId: 'retry-age-request',
        }, { attempts: 2, backoff: { type: 'fixed', delay: 100 } })
        await job.waitUntilFinished(queueEvents, 5000)
        expect(createdTimes).toEqual([createdAt, createdAt])
        expect(starts.map(item => item.attempt)).toEqual([1, 2])
        expect(starts[0].queueWaitMs).toBeGreaterThanOrEqual(100)
        expect(starts[1].queueWaitMs).toBeGreaterThanOrEqual(starts[0].queueWaitMs + 140)
        expect(await metrics.render()).toContain('cf_clearance_scraper_queue_wait_seconds_count{mode="turnstile-min",attempt="2"} 1')
        expect((await queue.getJob(job.id)).data.createdAt).toBe(createdAt)
    } finally {
        await cleanupTestResources({ resources: [worker, queueEvents, queue], producerRedis, workerRedis, prefix })
    }
}, 10000)

integrationTest('cancels an active encrypted job and does not retain a result', async () => {
    const { queueName, prefix } = uniqueIdentity('cancel')
    const { producerRedis, workerRedis } = await openRedisPair()
    const codec = createPayloadCodec({ key: TEST_KEY, maxResultBytes: 1024 * 1024 })
    const resultStore = createResultStore({ redis: producerRedis, codec, prefix, ttlSeconds: 5 })
    let resolveActive
    const active = new Promise(resolve => {
        resolveActive = resolve
    })
    const executor = {
        execute: jest.fn((_payload, { signal }) => new Promise((resolve, reject) => {
            resolveActive()
            signal.addEventListener('abort', () => reject(new Error('executor aborted')), { once: true })
        })),
    }
    const processor = createJobProcessor({
        codec,
        executor,
        resultStore,
        redis: workerRedis,
        prefix,
        clock: { now: Date.now },
        cancelPollMs: 20,
    })
    const queue = new Queue(queueName, { connection: producerRedis, prefix })
    const queueEvents = new QueueEvents(queueName, { connection: workerRedis, prefix })
    const worker = new Worker(queueName, processor, {
        connection: workerRedis,
        prefix,
        concurrency: 1,
    })
    worker.on('error', () => {})
    queueEvents.on('error', () => {})

    try {
        await Promise.all([queueEvents.waitUntilReady(), worker.waitUntilReady()])
        const job = await queue.add('cancel', {
            payload: await codec.encodePayload({ mode: 'source' }),
            createdAt: Date.now(),
            deadlineAt: Date.now() + 10000,
            requestId: 'cancel-request',
        }, { attempts: 2, removeOnFail: false })
        const completion = job.waitUntilFinished(queueEvents, 5000)
        await active
        await producerRedis.set(`${prefix}:cancel:${job.id}`, '1', 'EX', 10)

        await expect(completion).rejects.toThrow('Request was cancelled')
        await expect(resultStore.take(job.id)).resolves.toBeNull()
        expect(executor.execute).toHaveBeenCalledTimes(1)
    } finally {
        await cleanupTestResources({
            resources: [worker, queueEvents, queue],
            producerRedis,
            workerRedis,
            prefix,
        })
    }
})

integrationTest('recovers a stalled job on another worker after the first worker process crashes', async () => {
    const { queueName, prefix } = uniqueIdentity('stalled')
    const { producerRedis, workerRedis } = await openRedisPair()
    const queue = new Queue(queueName, { connection: producerRedis, prefix })
    const queueEvents = new QueueEvents(queueName, { connection: workerRedis, prefix })
    queueEvents.on('error', () => {})
    let recoveryWorker
    let child

    try {
        await queueEvents.waitUntilReady()
        child = fork(path.join(__dirname, 'fixtures', 'queueWorker.js'), [], {
            env: {
                ...process.env,
                REDIS_HOST: redisConfig.host,
                REDIS_PORT: String(redisConfig.port),
                REDIS_DB: String(redisConfig.db),
                QUEUE_NAME: queueName,
                QUEUE_PREFIX: prefix,
                QUEUE_WORKER_FIXTURE: 'true',
            },
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        })
        await waitForChildMessage(child, 'ready')

        const childActive = waitForChildMessage(child, 'active')
        const job = await queue.add('stalled', { safe: true }, {
            attempts: 1,
            removeOnComplete: false,
            removeOnFail: false,
        })
        const completion = job.waitUntilFinished(queueEvents, 10000)
        const activeMessage = await childActive
        expect(activeMessage.jobId).toBe(job.id)
        const childExited = new Promise(resolve => child.once('exit', resolve))
        child.send({ type: 'crash' })
        await childExited

        let recoveredAttemptsStarted
        recoveryWorker = new Worker(queueName, async recoveredJob => {
            recoveredAttemptsStarted = recoveredJob.attemptsStarted
            return { recoveredBy: 'worker-b' }
        }, {
            connection: workerRedis,
            prefix,
            concurrency: 1,
            lockDuration: 300,
            stalledInterval: 100,
            maxStalledCount: 1,
        })
        recoveryWorker.on('error', () => {})
        await recoveryWorker.waitUntilReady()

        await expect(completion).resolves.toEqual({ recoveredBy: 'worker-b' })
        expect(recoveredAttemptsStarted).toBeGreaterThanOrEqual(2)
    } finally {
        await stopChild(child)
        await cleanupTestResources({
            resources: [recoveryWorker, queueEvents, queue],
            producerRedis,
            workerRedis,
            prefix,
        })
    }
})
