const crypto = require('node:crypto')

const IORedis = require('ioredis')
const { Queue } = require('bullmq')

const { createQueueRuntime } = require('../src/queue/runtime')

const RUN_INTEGRATION = process.env.RUN_REDIS_INTEGRATION === 'true'
const integrationTest = RUN_INTEGRATION ? test : test.skip
const TEST_KEY = Buffer.alloc(32, 23)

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
    if (db !== 15) throw new Error('Redis integration tests require REDIS_DB=15')
    return { host, port, db }
}

const redisConfig = RUN_INTEGRATION ? safeRedisConfig(process.env) : null

function deferred() {
    let resolve
    const promise = new Promise(resolvePromise => {
        resolve = resolvePromise
    })
    return { promise, resolve }
}

function uniqueConfig(label, workerConcurrency = 6) {
    const suffix = crypto.randomUUID().replaceAll('-', '')
    return {
        config: {
            redis: { ...redisConfig, rejectPercent: 85 },
            queue: {
                prefix: `cfcs-mr-${suffix}`,
                name: `${label}-${suffix}`,
                workerConcurrency,
                maxWaiting: 100,
                attempts: 1,
                backoffMs: 100,
            },
            timeouts: { queueWaitMs: 5000, browserMs: 2000, requestMs: 15000 },
            result: { ttlSeconds: 10, maxBytes: 1024 * 1024, compression: 'gzip' },
            encryptionKey: TEST_KEY,
        },
    }
}

function fakeBrowserManager() {
    let ready = false
    const readyListeners = new Set()

    function publishReady(value) {
        ready = value
        for (const listener of [...readyListeners]) listener(value)
    }

    return {
        async start() { publishReady(true) },
        isReady() { return ready },
        onReadyChange(listener) {
            readyListeners.add(listener)
            let subscribed = true
            return () => {
                if (!subscribed) return
                subscribed = false
                readyListeners.delete(listener)
            }
        },
        async close() {
            publishReady(false)
            readyListeners.clear()
        },
    }
}

test('fake browser manager publishes state-first readiness and clears terminal listeners', async () => {
    const manager = fakeBrowserManager()
    const transitions = []
    const removedTransitions = []
    manager.onReadyChange(ready => {
        transitions.push({ ready, observedReady: manager.isReady() })
    })
    const unsubscribe = manager.onReadyChange(ready => removedTransitions.push(ready))

    await manager.start()
    unsubscribe()
    unsubscribe()
    await manager.close()
    await manager.start()

    expect(transitions).toEqual([
        { ready: true, observedReady: true },
        { ready: false, observedReady: false },
    ])
    expect(removedTransitions).toEqual([true])
})

function createTrackedRuntime({ config, pod, execute, onQueue }) {
    class TrackedQueue extends Queue {
        constructor(...args) {
            super(...args)
            onQueue?.(this)
        }
    }

    return createQueueRuntime({
        config,
        Queue: TrackedQueue,
        createBrowserManager: () => fakeBrowserManager(),
        createJobExecutor: () => ({
            execute: data => execute(data, pod),
        }),
        launchOptions: {},
        cancelPollMs: 20,
    })
}

async function cleanupPrefix(prefix) {
    const redis = new IORedis({
        ...redisConfig,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
    })
    redis.on('error', () => {})
    try {
        await redis.connect()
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
    } finally {
        await redis.quit().catch(() => redis.disconnect())
    }
}

async function cleanupRuntimes(runtimes, prefix) {
    let firstError = null
    const closeOutcomes = await Promise.allSettled(
        runtimes.map(runtime => runtime.close()),
    )
    for (const outcome of closeOutcomes) {
        if (outcome.status === 'rejected') firstError ||= outcome.reason
    }
    try {
        await cleanupPrefix(prefix)
    } catch (error) {
        firstError ||= error
    }
    if (firstError) throw firstError
}

async function waitFor(predicate, timeoutMs = 5000) {
    const deadlineAt = Date.now() + timeoutMs
    while (!predicate()) {
        if (Date.now() >= deadlineAt) throw new Error('Timed out waiting for distributed work')
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

jest.setTimeout(25000)

integrationTest('submits through paused pod A, executes on pod B, and returns through pod A', async () => {
    const { config } = uniqueConfig('cross-pod')
    const executions = []
    const primeGate = deferred()
    const allPrimeJobsStarted = deferred()
    let primeJobsStarted = 0
    let primeSubmissions = []
    const runtimeA = createTrackedRuntime({
        config,
        pod: 'pod-a',
        execute: async (data, pod) => {
            executions.push(pod)
            if (data.marker.startsWith('prime-')) {
                primeJobsStarted += 1
                if (primeJobsStarted === config.queue.workerConcurrency) {
                    allPrimeJobsStarted.resolve()
                }
                await primeGate.promise
            }
            return { code: 200, pod, marker: data.marker }
        },
    })
    const runtimeB = createTrackedRuntime({
        config,
        pod: 'pod-b',
        execute: async (data, pod) => {
            executions.push(pod)
            return { code: 200, pod, marker: data.marker }
        },
    })

    try {
        await runtimeA.start()
        primeSubmissions = Array.from(
            { length: config.queue.workerConcurrency },
            (_value, index) => runtimeA.producer.submit(
                { mode: 'source', marker: `prime-${index}` },
                { requestId: `prime-${index}-${crypto.randomUUID()}` },
            ),
        )
        await allPrimeJobsStarted.promise
        await runtimeA.pause()
        primeGate.resolve()
        await Promise.all(primeSubmissions)
        executions.length = 0
        await runtimeB.start()

        await expect(runtimeA.producer.submit(
            { mode: 'source', marker: 'from-a' },
            { requestId: `cross-${crypto.randomUUID()}` },
        )).resolves.toEqual({ code: 200, pod: 'pod-b', marker: 'from-a' })
        expect(executions).toEqual(['pod-b'])
    } finally {
        primeGate.resolve()
        await Promise.allSettled(primeSubmissions)
        await cleanupRuntimes([runtimeA, runtimeB], config.queue.prefix)
    }
})

integrationTest('runs 18 simultaneous jobs across three runtimes without exceeding concurrency six per runtime', async () => {
    const { config } = uniqueConfig('capacity', 6)
    const gate = deferred()
    const producerQueues = []
    const activity = new Map(['pod-a', 'pod-b', 'pod-c'].map(pod => [pod, {
        active: 0,
        peak: 0,
        completed: 0,
    }]))
    const runtimes = ['pod-a', 'pod-b', 'pod-c'].map(pod => createTrackedRuntime({
        config,
        pod,
        onQueue: queue => producerQueues.push(queue),
        execute: async (data, executingPod) => {
            const state = activity.get(executingPod)
            state.active += 1
            state.peak = Math.max(state.peak, state.active)
            await gate.promise
            state.active -= 1
            state.completed += 1
            return { code: 200, pod: executingPod, marker: data.marker }
        },
    }))
    let submissions = []

    try {
        await Promise.all(runtimes.map(runtime => runtime.start()))
        expect(producerQueues.map(queue => queue.listenerCount('closing'))).toEqual([0, 0, 0, 0, 0, 0])
        submissions = Array.from({ length: 18 }, (_value, index) => (
            runtimes[0].producer.submit(
                { mode: 'source', marker: index },
                { requestId: `capacity-${index}-${crypto.randomUUID()}` },
            )
        ))

        await waitFor(() => [...activity.values()]
            .reduce((sum, state) => sum + state.active, 0) === 18)
        expect(producerQueues).toHaveLength(6)
        expect(producerQueues.map(queue => queue.listenerCount('closing'))).toEqual([0, 18, 0, 0, 0, 0])
        for (const state of activity.values()) expect(state.peak).toBeLessThanOrEqual(6)
        expect([...activity.values()].reduce((sum, state) => sum + state.active, 0)).toBe(18)

        gate.resolve()
        const results = await Promise.all(submissions)
        expect(results).toHaveLength(18)
        expect(new Set(results.map(result => result.marker)).size).toBe(18)
        expect([...activity.values()].reduce((sum, state) => sum + state.completed, 0)).toBe(18)
        expect(producerQueues.map(queue => queue.listenerCount('closing'))).toEqual([0, 0, 0, 0, 0, 0])
        for (const state of activity.values()) expect(state.peak).toBeLessThanOrEqual(6)
    } finally {
        gate.resolve()
        await Promise.allSettled(submissions)
        await cleanupRuntimes(runtimes, config.queue.prefix)
    }
})
