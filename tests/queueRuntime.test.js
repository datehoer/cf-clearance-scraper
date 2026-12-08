const { EventEmitter } = require('node:events')

const { createQueueRuntime } = require('../src/queue/runtime')

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

async function waitUntilCalled(mock, attempts = 20) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (mock.mock.calls.length > 0) return
        await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error('Expected mock to be called')
}

function testConfig() {
    return {
        redis: { host: '10.0.0.8', port: 6380, db: 5, rejectPercent: 87 },
        queue: {
            prefix: 'test-prefix',
            name: 'test-queue',
            workerConcurrency: 6,
            vmWorkerConcurrency: 2,
            cfsolveWorkerConcurrency: 1,
            maxWaiting: 101,
            attempts: 3,
            backoffMs: 1200,
        },
        timeouts: {
            queueWaitMs: 110000,
            browserMs: 60000,
            browserCleanupMs: 10000,
            requestMs: 175000,
        },
        browser: { recycleMaxJobs: 1500, recycleHeapUsedBytes: 681574400 },
        result: { ttlSeconds: 61, maxBytes: 4097, compression: 'gzip' },
        encryptionKey: Buffer.alloc(32, 7),
    }
}

function createHarness({ connected = true, accepting = true } = {}) {
    const calls = []
    const redisInstances = []
    const queueInstances = []
    const queueEventsInstances = []
    const workerInstances = []
    const browserReadyListeners = new Set()
    const browserRecycleListeners = new Set()
    let browserReady = false
    let redisConnected = connected
    let redisAccepting = accepting

    function setBrowserReady(value) {
        browserReady = value
        for (const listener of [...browserReadyListeners]) listener(value)
    }

    class FakeRedis extends EventEmitter {
        constructor(options) {
            super()
            this.options = options
            this.quit = jest.fn(async () => {
                calls.push(`redis.${redisInstances.indexOf(this)}.quit`)
            })
            redisInstances.push(this)
        }
    }

    class FakeQueue extends EventEmitter {
        constructor(name, options) {
            super()
            this.name = name
            this.options = options
            this.waitUntilReady = jest.fn(async () => {
                calls.push('queue.waitUntilReady')
            })
            this.getWaitingCount = jest.fn().mockResolvedValue(3)
            this.getDelayedCount = jest.fn().mockResolvedValue(2)
            this.getWaiting = jest.fn().mockResolvedValue([{ timestamp: 50 }])
            this.close = jest.fn(async () => {
                calls.push('queue.close')
            })
            queueInstances.push(this)
        }
    }

    class FakeQueueEvents extends EventEmitter {
        constructor(name, options) {
            super()
            this.name = name
            this.options = options
            this.loop = deferred()
            this.run = jest.fn(() => {
                calls.push('queueEvents.run')
                return this.loop.promise
            })
            this.waitUntilReady = jest.fn(async () => {
                calls.push('queueEvents.waitUntilReady')
            })
            this.close = jest.fn(async () => {
                calls.push('queueEvents.close')
                this.loop.resolve()
            })
            queueEventsInstances.push(this)
        }
    }

    class FakeWorker extends EventEmitter {
        constructor(name, processor, options) {
            super()
            this.name = name
            this.processor = processor
            this.options = options
            this.loops = []
            this.loop = null
            this.runPromise = null
            this.running = false
            this.paused = false
            this.holdActiveJob = false
            this.run = jest.fn((...args) => FakeWorker.prototype.run.apply(this, args))
            this.waitUntilReady = jest.fn(async () => {
                calls.push('worker.waitUntilReady')
            })
            this.pause = jest.fn(async immediate => {
                calls.push(`worker.pause:${immediate}`)
                this.paused = true
                if (immediate || !this.running) return

                const loop = this.loop
                const runPromise = this.runPromise
                if (!this.holdActiveJob) loop.resolve()
                await runPromise
            })
            this.resume = jest.fn(() => {
                calls.push('worker.resume')
                this.paused = false
                if (!this.running) this.run()
            })
            this.close = jest.fn(async () => {
                calls.push('worker.close')
                this.loop?.resolve()
                await this.runPromise?.catch(() => {})
            })
            workerInstances.push(this)
        }

        run() {
            calls.push('worker.run')
            if (this.running) {
                return Promise.reject(new Error('Worker is already running.'))
            }

            this.running = true
            if (this.paused) {
                this.running = false
                return Promise.resolve()
            }

            const loop = deferred()
            this.loops.push(loop)
            this.loop = loop
            const runPromise = loop.promise.finally(() => {
                if (this.runPromise === runPromise) this.running = false
                this.holdActiveJob = false
            })
            this.runPromise = runPromise
            return runPromise
        }
    }

    const codec = { name: 'codec' }
    const resultStore = { name: 'resultStore' }
    const executor = { name: 'executor' }
    const processor = jest.fn()
    const producer = { submit: jest.fn() }
    const vmJobRunner = { submit: jest.fn() }
    const browserManager = {
        start: jest.fn(async () => {
            calls.push('browser.start')
            setBrowserReady(true)
            calls.push('browser.ready')
        }),
        isReady: jest.fn(() => browserReady),
        onReadyChange: jest.fn(listener => {
            browserReadyListeners.add(listener)
            return () => browserReadyListeners.delete(listener)
        }),
        onRecycleRequest: jest.fn(listener => {
            browserRecycleListeners.add(listener)
            return () => browserRecycleListeners.delete(listener)
        }),
        recordJobSettled: jest.fn(),
        recycle: jest.fn(async () => {
            calls.push('browser.recycle')
            setBrowserReady(false)
            setBrowserReady(true)
        }),
        close: jest.fn(async () => {
            calls.push('browser.close')
            setBrowserReady(false)
        }),
    }
    const redisHealth = {
        start: jest.fn(async () => {
            calls.push('redisHealth.start')
        }),
        stop: jest.fn(() => {
            calls.push('redisHealth.stop')
        }),
        isConnected: jest.fn(() => redisConnected),
        isAccepting: jest.fn(() => redisAccepting),
        snapshot: jest.fn(() => ({
            connected: redisConnected,
            accepting: redisAccepting,
            utilizationPercent: 12.5,
        })),
    }

    const factories = {
        createPayloadCodec: jest.fn(() => codec),
        createResultStore: jest.fn(() => resultStore),
        createRedisHealth: jest.fn(() => redisHealth),
        createBrowserManager: jest.fn(() => browserManager),
        createJobExecutor: jest.fn(() => executor),
        createJobProcessor: jest.fn(() => processor),
        createJobProducer: jest.fn(() => producer),
        createFairWorker: jest.fn(({ names, processor, connection, prefix, concurrency }) => {
            const worker = new FakeWorker(names.token, processor, {
                connection, prefix, concurrency, autorun: false,
            })
            worker.snapshot = () => ({ token: 0, source: 0 })
            return worker
        }),
        createVmJobRunner: jest.fn(() => vmJobRunner),
    }

    return {
        calls,
        Redis: FakeRedis,
        Queue: FakeQueue,
        QueueEvents: FakeQueueEvents,
        Worker: FakeWorker,
        redisInstances,
        queueInstances,
        queueEventsInstances,
        workerInstances,
        factories,
        codec,
        resultStore,
        executor,
        processor,
        producer,
        vmJobRunner,
        browserManager,
        browserReadyListeners,
        browserRecycleListeners,
        redisHealth,
        setBrowserReady,
        requestBrowserRecycle(reason) {
            for (const listener of [...browserRecycleListeners]) listener(reason)
        },
        setRedisConnected(value) { redisConnected = value },
        setRedisAccepting(value) { redisAccepting = value },
    }
}

function buildRuntime(harness, overrides = {}) {
    return createQueueRuntime({
        config: testConfig(),
        Redis: harness.Redis,
        Queue: harness.Queue,
        QueueEvents: harness.QueueEvents,
        Worker: harness.Worker,
        connect: jest.fn(),
        launchOptions: { headless: true },
        browserRetryDelayMs: 2345,
        endpoints: {
            getSource: jest.fn(),
            solveTurnstileMin: jest.fn(),
            solveTurnstileMax: jest.fn(),
            wafSession: jest.fn(),
            awsWafVmSession: jest.fn(),
        },
        clock: { now: jest.fn(() => 123) },
        cancelPollMs: 321,
        ...harness.factories,
        ...overrides,
    })
}

afterEach(() => {
    jest.restoreAllMocks()
})

test('assembles isolated Redis clients, BullMQ components, and module factories from config', () => {
    const harness = createHarness()
    const config = testConfig()
    const connect = jest.fn()
    const launchOptions = { headless: 'new' }
    const endpoints = {
        getSource: jest.fn(),
        solveTurnstileMin: jest.fn(),
        solveTurnstileMax: jest.fn(),
        wafSession: jest.fn(),
        awsWafVmSession: jest.fn(),
    }
    const clock = { now: jest.fn(() => 999) }
    const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() }
    const metrics = {
        bindCollector: jest.fn(),
        jobStalled: jest.fn(),
        redisConnectionError: jest.fn(),
    }

    const runtime = createQueueRuntime({
        config,
        Redis: harness.Redis,
        Queue: harness.Queue,
        QueueEvents: harness.QueueEvents,
        Worker: harness.Worker,
        connect,
        launchOptions,
        browserRetryDelayMs: 4567,
        endpoints,
        clock,
        logger,
        metrics,
        cancelPollMs: 789,
        ...harness.factories,
    })

    expect(harness.redisInstances.map(redis => redis.options)).toEqual([
        {
            host: config.redis.host,
            port: config.redis.port,
            db: config.redis.db,
            maxRetriesPerRequest: 1,
            enableOfflineQueue: false,
        },
        {
            host: config.redis.host,
            port: config.redis.port,
            db: config.redis.db,
            maxRetriesPerRequest: null,
        },
    ])
    expect(harness.queueInstances[0]).toMatchObject({
        name: config.queue.name,
        options: { connection: harness.redisInstances[0], prefix: config.queue.prefix },
    })
    expect(harness.queueEventsInstances[0]).toMatchObject({
        name: config.queue.name,
        options: {
            connection: harness.redisInstances[1],
            prefix: config.queue.prefix,
            autorun: false,
        },
    })
    expect(harness.workerInstances[0]).toMatchObject({
        name: config.queue.name,
        processor: harness.processor,
        options: {
            connection: harness.redisInstances[1],
            prefix: config.queue.prefix,
            concurrency: config.queue.workerConcurrency,
            autorun: false,
        },
    })
    expect(harness.queueInstances[0].getMaxListeners()).toBe(config.queue.maxWaiting * 2)
    expect(harness.queueEventsInstances[0].getMaxListeners()).toBe(EventEmitter.defaultMaxListeners)
    expect(harness.workerInstances[0].getMaxListeners()).toBe(EventEmitter.defaultMaxListeners)

    expect(harness.factories.createPayloadCodec).toHaveBeenCalledWith({
        key: config.encryptionKey,
        maxResultBytes: config.result.maxBytes,
    })
    expect(harness.factories.createResultStore).toHaveBeenCalledWith({
        redis: harness.redisInstances[0],
        codec: harness.codec,
        prefix: config.queue.prefix,
        ttlSeconds: config.result.ttlSeconds,
        metrics,
    })
    expect(harness.factories.createRedisHealth).toHaveBeenCalledWith({
        redis: harness.redisInstances[0],
        rejectPercent: config.redis.rejectPercent,
        pollIntervalMs: 5000,
        metrics,
        logger,
    })
    expect(harness.factories.createBrowserManager).toHaveBeenCalledWith({
        connect,
        launchOptions,
        retryDelayMs: 4567,
        recycleMaxJobs: config.browser.recycleMaxJobs,
        recycleHeapUsedBytes: config.browser.recycleHeapUsedBytes,
        recycleDrainTimeoutMs: config.timeouts.browserCleanupMs,
        onUnrecoverableRecycle: expect.any(Function),
        metrics,
        logger,
    })
    expect(harness.factories.createJobExecutor).toHaveBeenCalledWith({
        browserManager: harness.browserManager,
        browserTimeoutMs: config.timeouts.browserMs,
        browserCleanupTimeoutMs: config.timeouts.browserCleanupMs,
        metrics,
        logger,
        endpoints,
    })
    expect(harness.factories.createJobProcessor).toHaveBeenCalledWith({
        browserTimeoutMs: config.timeouts.browserMs,
        browserCleanupTimeoutMs: config.timeouts.browserCleanupMs,
        backoffMs: config.queue.backoffMs,
        codec: harness.codec,
        executor: harness.executor,
        resultStore: harness.resultStore,
        redis: harness.redisInstances[1],
        prefix: config.queue.prefix,
        clock,
        cancelPollMs: 789,
        metrics,
        logger,
    })
    expect(harness.factories.createJobProducer).toHaveBeenCalledWith({
        queue: harness.queueInstances[0],
        queueEvents: harness.queueEventsInstances[0],
        getWaitingCount: expect.any(Function),
        redis: harness.redisInstances[0],
        redisHealth: harness.redisHealth,
        codec: harness.codec,
        resultStore: harness.resultStore,
        prefix: config.queue.prefix,
        maxWaiting: config.queue.maxWaiting,
        queueWaitTimeoutMs: config.timeouts.queueWaitMs,
        requestDeadlineMs: config.timeouts.requestMs,
        sourceRequestDeadlineMs: config.timeouts.sourceRequestMs,
        sourceQueueWaitTimeoutMs: config.timeouts.sourceQueueWaitMs,
        attempts: config.queue.attempts,
        backoffMs: config.queue.backoffMs,
        clock,
        logger,
    })
    expect(harness.factories.createVmJobRunner).toHaveBeenCalledWith({
        execute: expect.any(Function),
        concurrency: config.queue.vmWorkerConcurrency,
        maxWaiting: config.queue.maxWaiting,
        requestTimeoutMs: config.timeouts.requestMs,
    })
    expect(runtime.producer).not.toBe(harness.producer)
    expect(metrics.bindCollector).toHaveBeenCalledTimes(1)

    const serializedSnapshot = JSON.stringify(runtime.snapshot())
    expect(serializedSnapshot).not.toContain(config.redis.host)
    expect(serializedSnapshot).not.toContain(config.encryptionKey.toString('base64'))
    expect(serializedSnapshot).not.toContain('redisInstances')
    expect(runtime.snapshot()).toEqual({
        ready: false,
        started: false,
        paused: false,
        closing: false,
        closed: false,
        browserReady: false,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
        backgroundHealthy: true,
        redis: {
            connected: true,
            accepting: true,
            utilizationPercent: 12.5,
        },
    })
})

test('binds scrape-time queue gauges and records stalled and Redis events safely', async () => {
    const harness = createHarness()
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const metrics = {
        bindCollector: jest.fn(),
        jobStalled: jest.fn(),
        redisConnectionError: jest.fn(),
    }
    const runtime = buildRuntime(harness, {
        clock: { now: () => 1050 },
        logger,
        metrics,
    })

    const collector = metrics.bindCollector.mock.calls[0][0]
    await expect(collector()).resolves.toEqual({
        waitingJobs: 6,
        delayedJobs: 4,
        queueClasses: {
            token: { waitingJobs: 3, delayedJobs: 2, oldestWaitSeconds: 1 },
            source: { waitingJobs: 3, delayedJobs: 2, oldestWaitSeconds: 1 },
        },
        activeClasses: { token: 0, source: 0 },
        oldestWaitSeconds: 1,
        browserReady: false,
        redisMemoryRatio: 0.125,
    })

    harness.workerInstances[0].emit('stalled', 'job-sensitive-id')
    expect(metrics.jobStalled).toHaveBeenCalledWith({
        mode: 'unknown',
        attempt: 'unknown',
    })
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        event: 'worker_job_stalled',
        jobId: 'job-sensitive-id',
        outcome: 'failure',
    }))

    harness.redisInstances[0].emit('error', new Error('redis failed'))
    expect(metrics.redisConnectionError).toHaveBeenCalledTimes(1)
    await runtime.close()
})

test('starts the browser, queue, QueueEvents, and Worker in readiness order', async () => {
    const harness = createHarness({ connected: true, accepting: false })
    const runtime = buildRuntime(harness)

    expect(runtime.isReady()).toBe(false)
    await runtime.start()

    expect(harness.calls).toEqual([
        'browser.start',
        'browser.ready',
        'queue.waitUntilReady',
        'queue.waitUntilReady',
        'redisHealth.start',
        'queueEvents.run',
        'queueEvents.run',
        'queueEvents.waitUntilReady',
        'queueEvents.waitUntilReady',
        'worker.run',
        'worker.waitUntilReady',
    ])
    expect(runtime.isReady()).toBe(true)
    expect(runtime.snapshot().redis).toMatchObject({ connected: true, accepting: false })

    await runtime.close()
})

test('starts VM routing while Chromium is still unavailable', async () => {
    const harness = createHarness()
    const browserStart = deferred()
    harness.browserManager.start.mockImplementationOnce(() => {
        harness.calls.push('browser.start')
        return browserStart.promise
    })
    const runtime = buildRuntime(harness)

    await runtime.start()

    expect(runtime.isReady()).toBe(true)
    expect(runtime.snapshot()).toMatchObject({
        browserReady: false,
        workerReady: false,
    })
    expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(false)
    await runtime.close()
    browserStart.resolve()
})

test('routes VM jobs outside the browser queue while preserving browser queue routing', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const options = { signal: new AbortController().signal }
    const vmData = { mode: 'waf-session', engine: 'vm', url: 'https://example.com' }
    const browserData = { mode: 'source', url: 'https://example.com' }

    runtime.producer.submit(vmData, options)
    runtime.producer.submit(browserData, options)

    expect(harness.vmJobRunner.submit).toHaveBeenCalledWith(vmData, options)
    expect(harness.producer.submit).toHaveBeenCalledWith(browserData, options)
})

test('routes cfsolve through an independent runner capped by the source deadline', () => {
    const harness = createHarness()
    const nativeRunner = { submit: jest.fn() }
    harness.factories.createVmJobRunner.mockReturnValueOnce(harness.vmJobRunner)
        .mockReturnValueOnce(nativeRunner)
    const config = testConfig()
    config.timeouts.sourceRequestMs = 45000
    const runtime = buildRuntime(harness, { config })
    const input = { mode: 'source', engine: 'cfsolve', url: 'https://careers.cognizant.com/global-en/jobs' }
    const options = { requestTimeoutMs: 5000, signal: new AbortController().signal }
    runtime.producer.submit(input, options)
    expect(nativeRunner.submit).toHaveBeenCalledWith(input, { ...options, requestTimeoutMs: 2500 })
    expect(harness.vmJobRunner.submit).not.toHaveBeenCalled()
    expect(harness.producer.submit).not.toHaveBeenCalled()
    expect(harness.factories.createVmJobRunner).toHaveBeenNthCalledWith(2, {
        execute: expect.any(Function), concurrency: 1, maxWaiting: config.queue.maxWaiting,
        requestTimeoutMs: 45000,
    })
})

test('recovers an exhausted native solve through the existing source browser producer', async () => {
    const harness = createHarness()
    const nativeRunner = { submit: jest.fn().mockRejectedValue(Object.assign(new Error('rejected'), {
        code: 'CFSOLVE_CHALLENGE_FAILED', statusCode: 500, retryable: false,
    })) }
    harness.factories.createVmJobRunner.mockReturnValueOnce(harness.vmJobRunner)
        .mockReturnValueOnce(nativeRunner)
    const runtime = buildRuntime(harness)
    harness.producer.submit.mockResolvedValue({ code: 200, status: 200,
        source: '<h1>YMCA jobs</h1>', finalUrl: 'https://www.ymca.org/' })
    const input = { mode: 'source', engine: 'cfsolve', url: 'https://www.ymca.org/' }
    await expect(runtime.producer.submit(input, { requestId: 'fallback-request' }))
        .resolves.toMatchObject({ code: 200, engine_used: 'browser',
            fallback: { from: 'cfsolve', error: { errorCode: 'CFSOLVE_CHALLENGE_FAILED' } } })
    expect(harness.producer.submit).toHaveBeenCalledWith({ mode: 'source', url: input.url },
        expect.objectContaining({ requestId: 'fallback-request', requestTimeoutMs: expect.any(Number) }))
})

test('waits for the producer Queue connection before the initial Redis health check', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const producerReady = deferred()
    harness.queueInstances[0].waitUntilReady.mockImplementationOnce(() => {
        harness.calls.push('queue.waitUntilReady')
        return producerReady.promise
    })

    const startPromise = runtime.start()
    await waitUntilCalled(harness.queueInstances[0].waitUntilReady)

    expect(harness.redisHealth.start).not.toHaveBeenCalled()
    expect(harness.calls).toEqual([
        'browser.start',
        'browser.ready',
        'queue.waitUntilReady',
        'queue.waitUntilReady',
    ])

    producerReady.resolve()
    await startPromise
    expect(harness.calls.indexOf('queue.waitUntilReady'))
        .toBeLessThan(harness.calls.indexOf('redisHealth.start'))
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('refuses to start Worker fetching when the initial Redis check is disconnected', async () => {
    const harness = createHarness({ connected: false })
    const runtime = buildRuntime(harness)

    await expect(runtime.start()).rejects.toThrow('Redis is not connected')

    expect(harness.workerInstances[0].run).not.toHaveBeenCalled()
    expect(runtime.isReady()).toBe(false)
    await runtime.close()
})

test('rolls back a later startup failure, preserves it over cleanup errors, and closes once', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const startupError = new Error('Worker readiness failed')
    const cleanupError = new Error('Browser cleanup failed')
    harness.workerInstances[0].waitUntilReady.mockImplementationOnce(async () => {
        harness.calls.push('worker.waitUntilReady')
        throw startupError
    })
    harness.browserManager.close.mockImplementationOnce(async () => {
        harness.calls.push('browser.close')
        harness.setBrowserReady(false)
        throw cleanupError
    })

    await expect(runtime.start()).rejects.toBe(startupError)

    expect(harness.calls).toEqual([
        'browser.start',
        'browser.ready',
        'queue.waitUntilReady',
        'queue.waitUntilReady',
        'redisHealth.start',
        'queueEvents.run',
        'queueEvents.run',
        'queueEvents.waitUntilReady',
        'queueEvents.waitUntilReady',
        'worker.run',
        'worker.waitUntilReady',
        'worker.pause:true',
        'worker.close',
        'browser.close',
        'queueEvents.close',
        'queueEvents.close',
        'queue.close',
        'queue.close',
        'redisHealth.stop',
        'redis.0.quit',
        'redis.1.quit',
    ])
    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        started: false,
        closing: false,
        closed: true,
        browserReady: false,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
    })

    const firstLateClose = runtime.close()
    const secondLateClose = runtime.close()
    expect(secondLateClose).toBe(firstLateClose)
    await expect(firstLateClose).rejects.toBe(cleanupError)
    expect(harness.workerInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.browserManager.close).toHaveBeenCalledTimes(1)
    expect(harness.queueEventsInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.queueInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[0].quit).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[1].quit).toHaveBeenCalledTimes(1)
})

test.each([
    ['Queue', harness => harness.queueInstances[0].waitUntilReady, 'queue.waitUntilReady'],
    ['QueueEvents', harness => harness.queueEventsInstances[0].waitUntilReady, 'queueEvents.waitUntilReady'],
    ['Worker', harness => harness.workerInstances[0].waitUntilReady, 'worker.waitUntilReady'],
])('does not restore readiness when %s becomes ready after close', async (_name, selectWait, callName) => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const ready = deferred()
    const waitUntilReady = selectWait(harness)
    waitUntilReady.mockImplementationOnce(() => {
        harness.calls.push(callName)
        return ready.promise
    })

    const startPromise = runtime.start()
    await waitUntilCalled(waitUntilReady)
    await runtime.close()
    ready.resolve()

    await expect(startPromise).resolves.toBeUndefined()
    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        started: false,
        closing: false,
        closed: true,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
    })
})

test('observes and suppresses a readiness rejection delivered after shutdown wins', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const ready = deferred()
    harness.queueInstances[0].waitUntilReady.mockImplementationOnce(() => {
        harness.calls.push('queue.waitUntilReady')
        return ready.promise
    })

    const startPromise = runtime.start()
    await waitUntilCalled(harness.queueInstances[0].waitUntilReady)
    await runtime.close()
    ready.reject(new Error('Queue connection closed during shutdown'))

    await expect(startPromise).resolves.toBeUndefined()
    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        started: false,
        closed: true,
        queueReady: false,
    })
})

test('derives readiness dynamically and pauses fetching idempotently without closing resources', async () => {
    const harness = createHarness({ connected: true, accepting: false })
    const runtime = buildRuntime(harness)
    await runtime.start()

    harness.setBrowserReady(false)
    expect(runtime.isReady()).toBe(true)
    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    harness.setRedisConnected(false)
    expect(runtime.isReady()).toBe(false)
    harness.setRedisConnected(true)
    expect(runtime.isReady()).toBe(true)

    const firstPause = runtime.pause()
    const secondPause = runtime.pause()
    expect(secondPause).toBe(firstPause)
    await firstPause

    expect(runtime.isReady()).toBe(false)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledTimes(2)
    expect(harness.workerInstances[0].pause).toHaveBeenNthCalledWith(1, false)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(true)
    expect(harness.workerInstances[0].close).not.toHaveBeenCalled()
    expect(harness.queueEventsInstances[0].close).not.toHaveBeenCalled()
    expect(harness.redisInstances[0].quit).not.toHaveBeenCalled()

    await runtime.close()
})

test('pauses the local Worker once immediately when the browser disconnects', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()

    harness.setBrowserReady(false)

    expect(runtime.isReady()).toBe(true)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledTimes(1)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(false)
    expect(harness.workerInstances[0].close).not.toHaveBeenCalled()
    expect(harness.browserManager.close).not.toHaveBeenCalled()
    expect(harness.queueEventsInstances[0].close).not.toHaveBeenCalled()
    expect(harness.queueInstances[0].close).not.toHaveBeenCalled()
    expect(harness.redisInstances[0].quit).not.toHaveBeenCalled()
    expect(harness.redisInstances[1].quit).not.toHaveBeenCalled()

    await runtime.close()
})

test('drains active work before recycling the browser and resumes without lowering concurrency', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    worker.holdActiveJob = true

    harness.requestBrowserRecycle('max_jobs')
    await waitUntilCalled(worker.pause)

    expect(worker.pause).toHaveBeenCalledWith(false)
    expect(harness.browserManager.recycle).not.toHaveBeenCalled()

    worker.loop.resolve()
    await waitUntilCalled(harness.browserManager.recycle)
    await new Promise(resolve => setImmediate(resolve))

    expect(harness.browserManager.recycle).toHaveBeenCalledWith('max_jobs')
    expect(worker.options.concurrency).toBe(6)
    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test.each([false, true])('memory pressure recycles before active jobs drain (ordinary recycle already pending: %s)', async alreadyPending => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    worker.holdActiveJob = true
    if (alreadyPending) harness.requestBrowserRecycle('max_jobs')

    harness.requestBrowserRecycle('container_memory')
    await waitUntilCalled(harness.browserManager.recycle)
    expect(worker.pause).toHaveBeenCalledWith(false)
    expect(harness.browserManager.recycle).toHaveBeenCalledWith('container_memory')
    expect(worker.resume).not.toHaveBeenCalled()
    expect(worker.options.concurrency).toBe(6)

    worker.loop.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(harness.browserManager.recycle).toHaveBeenCalledTimes(1)
    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('does not lose a cleanup recycle accepted after memory recovery while old jobs are still draining', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    worker.holdActiveJob = true
    harness.requestBrowserRecycle('container_memory')
    await waitUntilCalled(harness.browserManager.recycle)
    await new Promise(resolve => setImmediate(resolve))

    // The new browser is ready, but the previous Worker run has not drained.
    harness.requestBrowserRecycle('cleanup_timeout')
    worker.loop.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(harness.browserManager.recycle.mock.calls).toEqual([
        ['container_memory'], ['cleanup_timeout'],
    ])
    expect(worker.options.concurrency).toBe(6)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('handles renewed memory pressure on a new browser while old jobs are still draining', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    worker.holdActiveJob = true
    harness.requestBrowserRecycle('container_memory')
    await new Promise(resolve => setImmediate(resolve))
    harness.requestBrowserRecycle('container_memory')
    await new Promise(resolve => setImmediate(resolve))
    expect(harness.browserManager.recycle).toHaveBeenCalledTimes(2)
    worker.loop.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('does not start deferred memory recycling after shutdown begins', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    harness.requestBrowserRecycle('container_memory')
    await runtime.close()
    expect(harness.browserManager.recycle).not.toHaveBeenCalled()
})

test('records settled worker events for recycle thresholds', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)

    harness.workerInstances[0].emit('completed', { id: '1' })
    harness.workerInstances[0].emit('failed', { id: '2' }, new Error('failed'))

    expect(harness.browserManager.recordJobSettled).toHaveBeenCalledTimes(2)
    await runtime.close()
})

test('waits for a transient browser pause before resuming Worker fetching', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    const pausedRun = worker.loop
    worker.holdActiveJob = true

    harness.setBrowserReady(false)
    expect(runtime.isReady()).toBe(true)
    expect(worker.pause).toHaveBeenCalledWith(false)

    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).not.toHaveBeenCalled()
    expect(runtime.isReady()).toBe(true)

    pausedRun.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('invalidates a stale reconnect while browser pause is pending and resumes on a later ready event', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    const pausedRun = worker.loop
    worker.holdActiveJob = true

    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    harness.setBrowserReady(false)
    expect(runtime.isReady()).toBe(true)
    expect(worker.pause).toHaveBeenCalledTimes(1)

    pausedRun.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).not.toHaveBeenCalled()
    expect(runtime.isReady()).toBe(true)

    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('does not resume from the initial browser ready notification before Worker startup', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const queueReady = deferred()
    harness.queueInstances[0].waitUntilReady.mockImplementationOnce(() => {
        harness.calls.push('queue.waitUntilReady')
        return queueReady.promise
    })

    expect(harness.browserManager.onReadyChange).toHaveBeenCalledTimes(1)
    expect(harness.browserReadyListeners.size).toBe(1)
    const startPromise = runtime.start()
    await waitUntilCalled(harness.queueInstances[0].waitUntilReady)

    expect(harness.workerInstances[0].resume).not.toHaveBeenCalled()
    expect(harness.calls).toEqual([
        'browser.start',
        'browser.ready',
        'queue.waitUntilReady',
        'queue.waitUntilReady',
    ])
    expect(harness.queueEventsInstances[0].run).not.toHaveBeenCalled()
    expect(harness.workerInstances[0].run).not.toHaveBeenCalled()

    queueReady.resolve()
    await startPromise
    expect(harness.calls.indexOf('queue.waitUntilReady'))
        .toBeLessThan(harness.calls.indexOf('queueEvents.run'))
    expect(harness.calls.indexOf('queueEvents.run'))
        .toBeLessThan(harness.calls.indexOf('worker.run'))
    expect(harness.workerInstances[0].resume).not.toHaveBeenCalled()
    await runtime.close()
})

test('keeps permanent pause idempotent and authoritative over browser reconnects', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    const pausedRun = worker.loop
    worker.holdActiveJob = true

    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    const firstPause = runtime.pause()
    const secondPause = runtime.pause()

    expect(secondPause).toBe(firstPause)
    expect(runtime.isReady()).toBe(false)
    expect(worker.pause.mock.calls).toEqual([[false]])
    expect(worker.resume).not.toHaveBeenCalled()

    pausedRun.resolve()
    await firstPause
    expect(worker.pause.mock.calls).toEqual([[false], [true]])
    expect(worker.resume).not.toHaveBeenCalled()

    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).not.toHaveBeenCalled()
    expect(runtime.isReady()).toBe(false)
    await runtime.close()
})

test('unsubscribes reconnect handling before browser close and ignores late ready events', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const worker = harness.workerInstances[0]
    const pausedRun = worker.loop
    worker.holdActiveJob = true
    harness.browserManager.close.mockImplementationOnce(async () => {
        harness.calls.push('browser.close')
        harness.setBrowserReady(true)
    })

    expect(harness.browserReadyListeners.size).toBe(1)
    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    const closePromise = runtime.close()

    expect(harness.browserReadyListeners.size).toBe(0)
    expect(worker.pause.mock.calls).toEqual([[false]])
    expect(worker.resume).not.toHaveBeenCalled()

    pausedRun.resolve()
    await closePromise
    expect(worker.pause.mock.calls).toEqual([[false], [true]])
    expect(harness.calls.indexOf('worker.pause:true'))
        .toBeLessThan(harness.calls.indexOf('browser.close'))
    expect(worker.resume).not.toHaveBeenCalled()

    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).not.toHaveBeenCalled()
    expect(runtime.isReady()).toBe(false)
})

test('observes transient browser pause rejection without an unhandled rejection', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const browserPause = deferred()
    const unhandledRejections = []
    const onUnhandledRejection = error => unhandledRejections.push(error)
    process.on('unhandledRejection', onUnhandledRejection)

    try {
        await runtime.start()
        harness.workerInstances[0].pause.mockImplementation(immediate => {
            harness.calls.push(`worker.pause:${immediate}`)
            return immediate ? Promise.resolve() : browserPause.promise
        })

        harness.setBrowserReady(false)
        await waitUntilCalled(harness.workerInstances[0].pause)
        browserPause.reject(new Error(`pause failed at ${testConfig().redis.host}`))
        await new Promise(resolve => setImmediate(resolve))

        expect(unhandledRejections).toEqual([])
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(logger.error.mock.calls[0])).not.toContain(testConfig().redis.host)
        expect(runtime.snapshot()).toMatchObject({
            ready: false,
            workerReady: false,
            backgroundHealthy: false,
        })

        harness.setBrowserReady(true)
        await new Promise(resolve => setImmediate(resolve))
        expect(harness.workerInstances[0].resume).not.toHaveBeenCalled()
    } finally {
        process.removeListener('unhandledRejection', onUnhandledRejection)
        await runtime.close().catch(() => {})
    }
})

test('treats Worker run fulfillment caused by transient browser pause as expected', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    await runtime.start()

    harness.setBrowserReady(false)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(false)
    harness.workerInstances[0].loop.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.snapshot()).toMatchObject({
        ready: true,
        workerReady: false,
        backgroundHealthy: true,
    })
    expect(logger.error).not.toHaveBeenCalled()

    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(harness.workerInstances[0].resume).toHaveBeenCalledTimes(1)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('treats a setup-phase Worker run continued by resume as still unexpected on fulfillment', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const worker = harness.workerInstances[0]
    await runtime.start()
    worker.pause.mockImplementationOnce(async immediate => {
        harness.calls.push(`worker.pause:${immediate}`)
        worker.paused = true
    })

    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))

    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(worker.run).toHaveBeenCalledTimes(1)
    expect(worker.running).toBe(true)
    expect(runtime.isReady()).toBe(true)

    worker.loop.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        workerReady: false,
        backgroundHealthy: false,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
        component: 'worker',
        message: 'worker run loop stopped unexpectedly',
    }))
    await runtime.close()
})

test('marks runtime unhealthy when a resumed Worker run fulfills unexpectedly', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const worker = harness.workerInstances[0]
    await runtime.start()

    harness.setBrowserReady(false)
    worker.loops[0].resolve()
    await new Promise(resolve => setImmediate(resolve))
    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))

    expect(worker.run).toHaveBeenCalledTimes(2)
    worker.loops[1].resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        workerReady: false,
        backgroundHealthy: false,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
        component: 'worker',
        message: 'worker run loop stopped unexpectedly',
    }))
    await runtime.close()
})

test('marks runtime unhealthy when a resumed Worker run rejects unexpectedly', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const worker = harness.workerInstances[0]
    await runtime.start()

    harness.setBrowserReady(false)
    worker.loops[0].resolve()
    await new Promise(resolve => setImmediate(resolve))
    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))

    expect(worker.run).toHaveBeenCalledTimes(2)
    const sensitiveMessage = `resumed run failed at ${testConfig().redis.host}`
    void worker.loops[1].promise.catch(() => {})
    worker.loops[1].reject(new Error(sensitiveMessage))
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        workerReady: false,
        backgroundHealthy: false,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(logger.error.mock.calls[0])
    expect(logged).toContain('worker')
    expect(logged).not.toContain(testConfig().redis.host)
    await runtime.close()
})

test('restores an inherited Worker run method after scoped resume interception', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    const worker = harness.workerInstances[0]
    const inheritedRun = Object.getPrototypeOf(worker).run
    delete worker.run
    expect(Object.hasOwn(worker, 'run')).toBe(false)
    expect(worker.run).toBe(inheritedRun)
    await runtime.start()

    const pausedRun = worker.loop
    worker.holdActiveJob = true
    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.resume).not.toHaveBeenCalled()

    pausedRun.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(worker.resume).toHaveBeenCalledTimes(1)
    expect(worker.loops).toHaveLength(2)
    expect(Object.hasOwn(worker, 'run')).toBe(false)
    expect(worker.run).toBe(inheritedRun)
    expect(runtime.isReady()).toBe(true)
    await runtime.close()
})

test('keeps expected Worker run ids isolated across two browser reconnect cycles', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const worker = harness.workerInstances[0]
    await runtime.start()

    worker.holdActiveJob = true
    const runA = worker.loop
    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    runA.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.loops).toHaveLength(2)
    expect(runtime.isReady()).toBe(true)

    worker.holdActiveJob = true
    const runB = worker.loop
    harness.setBrowserReady(false)
    harness.setBrowserReady(true)
    runB.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(worker.loops).toHaveLength(3)
    expect(worker.resume).toHaveBeenCalledTimes(2)
    expect(runtime.isReady()).toBe(true)

    const runC = worker.loop
    runC.resolve()
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        workerReady: false,
        backgroundHealthy: false,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
        component: 'worker',
        message: 'worker run loop stopped unexpectedly',
    }))
    await runtime.close()
})

test('closes every resource once in order and surfaces the first cleanup error', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)
    await runtime.start()
    const firstError = new Error('pause failed')
    harness.workerInstances[0].pause.mockImplementationOnce(async immediate => {
        harness.calls.push(`worker.pause:${immediate}`)
        throw firstError
    })
    harness.browserManager.close.mockImplementationOnce(async () => {
        harness.calls.push('browser.close')
        throw new Error('browser close failed')
    })

    const firstClose = runtime.close()
    const secondClose = runtime.close()
    expect(secondClose).toBe(firstClose)
    await expect(firstClose).rejects.toBe(firstError)
    await expect(secondClose).rejects.toBe(firstError)

    expect(harness.calls.slice(11)).toEqual([
        'worker.pause:true',
        'worker.close',
        'browser.close',
        'queueEvents.close',
        'queueEvents.close',
        'queue.close',
        'queue.close',
        'redisHealth.stop',
        'redis.0.quit',
        'redis.1.quit',
    ])
    expect(harness.workerInstances[0].pause).toHaveBeenCalledTimes(1)
    expect(harness.workerInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.browserManager.close).toHaveBeenCalledTimes(1)
    expect(harness.queueEventsInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.queueInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.redisHealth.stop).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[0].quit).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[1].quit).toHaveBeenCalledTimes(1)
    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        closing: false,
        closed: true,
    })
})

test.each([
    ['worker', harness => harness.workerInstances[0]],
    ['queueEvents', harness => harness.queueEventsInstances[0]],
])('observes a rejected %s run loop, logs safely, and marks runtime non-ready', async (component, selectComponent) => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    await runtime.start()
    expect(runtime.isReady()).toBe(true)

    const sensitiveMessage = [
        'background failed at',
        testConfig().redis.host,
        'https://username:password@example.test/private',
        testConfig().encryptionKey.toString('base64'),
    ].join(' ')
    selectComponent(harness).loop.reject(new Error(sensitiveMessage))
    await new Promise(resolve => setImmediate(resolve))

    expect(runtime.isReady()).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(logger.error.mock.calls[0])
    expect(logged).toContain(component)
    expect(logged).not.toContain(testConfig().redis.host)
    expect(logged).not.toContain('username:password')
    expect(logged).not.toContain(testConfig().encryptionKey.toString('base64'))

    await runtime.close()
})

test('handles component error events without throwing or exposing sensitive config', async () => {
    const harness = createHarness()
    const logger = { error: jest.fn() }
    const runtime = buildRuntime(harness, { logger })
    const message = `connection failed to ${testConfig().redis.host}`

    expect(() => harness.redisInstances[0].emit('error', new Error(message))).not.toThrow()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(logger.error.mock.calls[0])).not.toContain(testConfig().redis.host)
    expect(runtime.isReady()).toBe(false)

    await runtime.close()
})

test('returns the same promises for repeated start, pause, and close calls', async () => {
    const harness = createHarness()
    const runtime = buildRuntime(harness)

    const firstStart = runtime.start()
    const secondStart = runtime.start()
    expect(secondStart).toBe(firstStart)
    await firstStart
    expect(harness.browserManager.start).toHaveBeenCalledTimes(1)
    expect(harness.workerInstances[0].run).toHaveBeenCalledTimes(1)

    const firstPause = runtime.pause()
    const secondPause = runtime.pause()
    expect(secondPause).toBe(firstPause)
    await firstPause

    const firstClose = runtime.close()
    const secondClose = runtime.close()
    expect(secondClose).toBe(firstClose)
    await firstClose

    expect(harness.workerInstances[0].pause).toHaveBeenCalledTimes(1)
    expect(harness.workerInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.browserManager.close).toHaveBeenCalledTimes(1)
    expect(harness.queueEventsInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.queueInstances[0].close).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[0].quit).toHaveBeenCalledTimes(1)
    expect(harness.redisInstances[1].quit).toHaveBeenCalledTimes(1)
})
