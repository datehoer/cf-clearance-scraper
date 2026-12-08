const { EventEmitter } = require('node:events')

const { createLocalRuntime } = require('../src/queue/localRuntime')

function makeConfig(overrides = {}) {
    return {
        browser: { limit: 1, retryDelayMs: 3000, recycleMaxJobs: 10, recycleHeapUsedBytes: 1 },
        queue: { enabled: false, maxWaiting: 10, vmWorkerConcurrency: 1, cfsolveWorkerConcurrency: 1 },
        timeouts: {
            browserMs: 1000,
            browserCleanupMs: 100,
            requestMs: 5000,
            sourceRequestMs: 4000,
        },
        ...overrides,
    }
}

function makeBrowserManager(overrides = {}) {
    let ready = false
    return {
        start: jest.fn(async () => { ready = true }),
        close: jest.fn(async () => { ready = false }),
        isReady: jest.fn(() => ready),
        getBrowser: jest.fn(() => ({ isConnected: () => true })),
        ...overrides,
    }
}

function makeRuntime({ config = makeConfig(), browserManager = makeBrowserManager(), endpoints, factories } = {}) {
    const executor = { execute: jest.fn(async () => ({ source: '<html>', code: 200 })) }
    const runtime = createLocalRuntime({
        config,
        browserManager,
        endpoints: endpoints || {},
        factories: {
            createBrowserManager: jest.fn(() => browserManager),
            createJobExecutor: jest.fn(() => executor),
            createVmJobRunner: jest.fn(({ execute, concurrency }) => {
                let active = 0
                return {
                    concurrency,
                    execute,
                    async submit(data, options = {}) {
                        if (active >= concurrency) {
                            throw Object.assign(new Error('full'), {
                                code: 'QUEUE_FULL', statusCode: 429, retryable: true,
                            })
                        }
                        active += 1
                        try {
                            return await execute(data, { signal: options.signal, timeoutMs: 1000 })
                        } finally {
                            active -= 1
                        }
                    },
                }
            }),
            createCfsolveProducer: jest.fn(({ nativeProducer, browserProducer, requestDeadlineMs }) => ({
                submit: async (data, options = {}) => {
                    try {
                        return await nativeProducer.submit(data, {
                            ...options,
                            requestTimeoutMs: Math.floor(requestDeadlineMs / 2),
                        })
                    } catch (error) {
                        if (options.signal?.aborted) throw error
                        return browserProducer.submit({ ...data, engine: undefined }, options)
                    }
                },
            })),
            ...factories,
        },
    })
    return { runtime, executor, browserManager }
}

test('browser jobs are bounded by BROWSER_LIMIT and release their slot', async () => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const browserManager = makeBrowserManager()
    const { runtime, executor } = makeRuntime({ browserManager })
    executor.execute.mockImplementation(async () => {
        await gate
        return { source: '<html>', code: 200 }
    })

    const first = runtime.producer.submit({ mode: 'source', url: 'https://example.test/' })
    await expect(runtime.producer.submit({ mode: 'source', url: 'https://example.test/' }))
        .rejects.toMatchObject({ code: 'QUEUE_FULL', statusCode: 429, retryable: true })

    release()
    await expect(first).resolves.toEqual({ source: '<html>', code: 200 })
    await expect(runtime.producer.submit({ mode: 'source', url: 'https://example.test/' }))
        .resolves.toEqual({ source: '<html>', code: 200 })
})

test('native engines route around the browser slots', async () => {
    const browserManager = makeBrowserManager({
        getBrowser: jest.fn(() => { throw new Error('browser must not be used') }),
    })
    const { runtime, executor } = makeRuntime({ browserManager })
    executor.execute.mockImplementation(async data => (data.engine === 'vm'
        ? { cookies: [], headers: {}, engine_used: 'vm', code: 200 }
        : { source: '<html>', code: 200, status: 200, finalUrl: data.url, engine_used: 'cfsolve' }))

    await expect(runtime.producer.submit({
        mode: 'source', engine: 'cfsolve', url: 'https://example.test/',
    })).resolves.toMatchObject({ engine_used: 'cfsolve' })
    await expect(runtime.producer.submit({
        mode: 'waf-session', engine: 'vm', url: 'https://example.test/api',
    })).resolves.toMatchObject({ engine_used: 'vm', code: 200 })
    expect(browserManager.getBrowser).not.toHaveBeenCalled()
})

test('snapshot reports local readiness without a Redis dependency', async () => {
    const { runtime } = makeRuntime()

    expect(runtime.snapshot()).toMatchObject({
        ready: false,
        browserReady: false,
        queueReady: true,
        queueEventsReady: true,
        workerReady: true,
        // Without Redis the queue is always "connected"; admission readiness
        // follows pause/close rather than browser startup.
        redis: { connected: true, accepting: true },
        activeRequests: 0,
    })

    await runtime.start()
    expect(runtime.isReady()).toBe(true)
    expect(runtime.snapshot()).toMatchObject({
        ready: true,
        started: true,
        browserReady: true,
        redis: { connected: true, accepting: true },
    })

    await runtime.pause()
    expect(runtime.isReady()).toBe(false)
    expect(runtime.snapshot().redis.accepting).toBe(false)

    await runtime.close()
    expect(runtime.snapshot()).toMatchObject({ ready: false, browserReady: false })
})

test('rejects work after close and while paused', async () => {
    const { runtime } = makeRuntime()
    await runtime.start()
    await runtime.pause()
    await expect(runtime.producer.submit({ mode: 'source', url: 'https://example.test/' }))
        .rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE', statusCode: 503 })

    const resumed = makeRuntime()
    await resumed.runtime.close()
    await expect(resumed.runtime.producer.submit({ mode: 'source', url: 'https://example.test/' }))
        .rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE', statusCode: 503 })
})

test('honours an already-aborted request without touching the executor', async () => {
    const { runtime, executor } = makeRuntime()
    const controller = new AbortController()
    controller.abort()

    await expect(runtime.producer.submit(
        { mode: 'source', url: 'https://example.test/' },
        { signal: controller.signal },
    )).rejects.toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(executor.execute).not.toHaveBeenCalled()
})

test('closes idempotently and surfaces no error when shutdown repeats', async () => {
    const browserManager = makeBrowserManager()
    const { runtime } = makeRuntime({ browserManager })
    const first = runtime.close()
    const second = runtime.close()
    expect(second).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect(browserManager.close).toHaveBeenCalledTimes(1)
})

test('metrics observe a bounded remaining budget per browser job', async () => {
    const metrics = { observeRemainingBudget: jest.fn() }
    const config = makeConfig()
    const built = createLocalRuntime({
        config,
        browserManager: makeBrowserManager(),
        endpoints: {},
        metrics,
        clock: { now: jest.fn(() => 1000) },
        factories: {
            createBrowserManager: jest.fn(() => makeBrowserManager()),
            createJobExecutor: jest.fn(() => ({ execute: jest.fn(async () => ({ code: 200 })) })),
            createVmJobRunner: jest.fn(() => ({ submit: jest.fn() })),
            createCfsolveProducer: jest.fn(() => ({ submit: jest.fn() })),
        },
    })
    await built.producer.submit({ mode: 'source', url: 'https://example.test/' })
    expect(metrics.observeRemainingBudget).toHaveBeenCalledWith(expect.objectContaining({
        mode: 'source',
        attempt: 1,
        remainingBudgetMs: 5000,
    }))
})
