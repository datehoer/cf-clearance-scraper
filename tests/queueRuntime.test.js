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
            maxWaiting: 101,
            attempts: 3,
            backoffMs: 1200,
        },
        timeouts: { queueWaitMs: 110000, browserMs: 60000, requestMs: 175000 },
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
    let browserReady = false
    let redisConnected = connected
    let redisAccepting = accepting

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
            this.loop = deferred()
            this.run = jest.fn(() => {
                calls.push('worker.run')
                return this.loop.promise
            })
            this.waitUntilReady = jest.fn(async () => {
                calls.push('worker.waitUntilReady')
            })
            this.pause = jest.fn(async immediate => {
                calls.push(`worker.pause:${immediate}`)
            })
            this.close = jest.fn(async () => {
                calls.push('worker.close')
                this.loop.resolve()
            })
            workerInstances.push(this)
        }
    }

    // The fair dispatcher replaces the single BullMQ Worker: it owns both queue
    // groups and exposes the same lifecycle surface.
    const fairWorker = new (class extends EventEmitter {
        constructor() {
            super()
            this.loop = deferred()
            this.run = jest.fn(() => {
                calls.push('worker.run')
                return this.loop.promise
            })
            this.waitUntilReady = jest.fn(async () => {
                calls.push('worker.waitUntilReady')
            })
            this.pause = jest.fn(async immediate => {
                calls.push(`worker.pause:${immediate}`)
            })
            this.close = jest.fn(async () => {
                calls.push('worker.close')
                this.loop.resolve()
            })
            workerInstances.push(this)
        }
    })()

    const codec = { name: 'codec' }
    const resultStore = { name: 'resultStore' }
    const executor = { name: 'executor' }
    const processor = jest.fn()
    const producer = { submit: jest.fn() }
    const browserManager = {
        start: jest.fn(async () => {
            calls.push('browser.start')
            browserReady = true
            calls.push('browser.ready')
        }),
        isReady: jest.fn(() => browserReady),
        close: jest.fn(async () => {
            calls.push('browser.close')
            browserReady = false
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
        createFairWorker: jest.fn(() => fairWorker),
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
        fairWorker,
        factories,
        codec,
        resultStore,
        executor,
        processor,
        producer,
        browserManager,
        redisHealth,
        setBrowserReady(value) { browserReady = value },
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
    // Both queue groups are created; the fair dispatcher owns their workers.
    expect(harness.queueInstances.map(queue => queue.name)).toEqual([
        config.queue.name,
        `${config.queue.name}-source`,
    ])
    expect(harness.queueEventsInstances.map(events => events.name)).toEqual([
        config.queue.name,
        `${config.queue.name}-source`,
    ])
    expect(harness.fairWorker).toBeDefined()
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
        metrics,
        logger,
    })
    expect(harness.factories.createJobExecutor).toHaveBeenCalledWith({
        browserManager: harness.browserManager,
        browserTimeoutMs: config.timeouts.browserMs,
        endpoints,
        metrics,
    })
    expect(harness.factories.createJobProcessor).toHaveBeenCalledWith({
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
    expect(harness.factories.createFairWorker).toHaveBeenCalledWith(expect.objectContaining({
        names: { token: config.queue.name, source: `${config.queue.name}-source` },
        concurrency: config.queue.workerConcurrency,
        sourceReservedSlots: config.queue.sourceReservedSlots,
    }))
    expect(harness.factories.createJobProducer).toHaveBeenCalledTimes(2)
    expect(harness.factories.createJobProducer).toHaveBeenNthCalledWith(1, expect.objectContaining({
        queue: harness.queueInstances[0],
        queueEvents: harness.queueEventsInstances[0],
        redis: harness.redisInstances[0],
        redisHealth: harness.redisHealth,
        codec: harness.codec,
        resultStore: harness.resultStore,
        prefix: config.queue.prefix,
        maxWaiting: config.queue.maxWaiting,
        queueWaitTimeoutMs: config.timeouts.queueWaitMs,
        requestDeadlineMs: config.timeouts.requestMs,
        attempts: config.queue.attempts,
        backoffMs: config.queue.backoffMs,
        clock,
        logger,
    }))
    expect(harness.factories.createJobProducer).toHaveBeenNthCalledWith(2, expect.objectContaining({
        queue: harness.queueInstances[1],
        queueEvents: harness.queueEventsInstances[1],
    }))
    // The runtime exposes a routing facade: browser modes delegate to the
    // distributed producer, while the native engine keeps its own slots.
    expect(runtime.producer).not.toBe(harness.producer)
    // Browser modes delegate straight to the distributed producer.
    void runtime.producer.submit({ mode: 'source', url: 'https://example.test/' })
    expect(harness.producer.submit).toHaveBeenCalledWith(
        { mode: 'source', url: 'https://example.test/' },
        undefined,
    )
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
    // Admission is shared, so the gauges aggregate both queues.
    await expect(collector()).resolves.toEqual({
        waitingJobs: 6,
        delayedJobs: 4,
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
    expect(runtime.isReady()).toBe(false)
    harness.setBrowserReady(true)
    harness.setRedisConnected(false)
    expect(runtime.isReady()).toBe(false)
    harness.setRedisConnected(true)
    expect(runtime.isReady()).toBe(true)

    const firstPause = runtime.pause()
    const secondPause = runtime.pause()
    expect(secondPause).toBe(firstPause)
    await firstPause

    expect(runtime.isReady()).toBe(false)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledTimes(1)
    expect(harness.workerInstances[0].pause).toHaveBeenCalledWith(true)
    expect(harness.workerInstances[0].close).not.toHaveBeenCalled()
    expect(harness.queueEventsInstances[0].close).not.toHaveBeenCalled()
    expect(harness.redisInstances[0].quit).not.toHaveBeenCalled()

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

    expect(harness.calls.slice(harness.calls.indexOf('worker.pause:true'))).toEqual([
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

test('routes source jobs to the source queue and everything else to the token queue', async () => {
    const harness = createHarness()
    // Distinct producers per group so routing is observable.
    const proxies = []
    harness.factories.createJobProducer.mockImplementation(() => {
        const proxy = { submit: jest.fn(async () => ({ code: 200 })) }
        proxies.push(proxy)
        return proxy
    })
    const runtime = buildRuntime(harness)

    expect(proxies).toHaveLength(2)
    const [tokenProducer, sourceProducer] = proxies

    await runtime.producer.submit({ mode: 'source', url: 'https://example.test/' })
    expect(sourceProducer.submit).toHaveBeenCalledTimes(1)
    expect(tokenProducer.submit).not.toHaveBeenCalled()

    await runtime.producer.submit({ mode: 'turnstile-min', url: 'https://example.test/' })
    expect(tokenProducer.submit).toHaveBeenCalledTimes(1)
    expect(sourceProducer.submit).toHaveBeenCalledTimes(1)
})
