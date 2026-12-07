const { createLocalRuntime } = require('../src/queue/inProcessRuntime')
const { createHealthState } = require('../src/module/healthState')

function makeBrowserManager(overrides = {}) {
    return {
        start: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
        isReady: jest.fn(() => true),
        getBrowser: jest.fn(() => ({})),
        ...overrides,
    }
}

function makeConfig(overrides = {}) {
    return {
        browserLimit: 2,
        browserTimeoutMs: 1000,
        ...overrides,
    }
}

function makeEndpoints(result = { source: '<html>', code: 200 }) {
    return {
        getSource: jest.fn(async () => result),
    }
}

test('returns the executor result and caps concurrency at BROWSER_LIMIT', async () => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const endpoints = {
        getSource: jest.fn(async () => {
            await gate
            return '<html>'
        }),
    }
    const runtime = createLocalRuntime({
        config: makeConfig({ browserLimit: 1 }),
        browserManager: makeBrowserManager(),
        endpoints,
    })

    const first = runtime.producer.submit({ mode: 'source' })
    await expect(runtime.producer.submit({ mode: 'source' })).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryable: true,
    })

    release()
    await expect(first).resolves.toEqual({ source: '<html>', code: 200 })
    // Capacity is released once the in-flight job settles.
    await expect(runtime.producer.submit({ mode: 'source' })).resolves.toEqual({
        source: '<html>',
        code: 200,
    })
})

test.each([[30, 30], [2000, 1000]])(
    'caps the in-process timeout for a %i ms caller budget', async (requestTimeoutMs, expectedMs) => {
        const endpoints = makeEndpoints()
        const runtime = createLocalRuntime({ config: makeConfig(), browserManager: makeBrowserManager(), endpoints })
        await runtime.producer.submit({ mode: 'source' }, { requestTimeoutMs })
        expect(endpoints.getSource).toHaveBeenCalledWith({ mode: 'source' },
            expect.objectContaining({ timeoutMs: expectedMs }))
    },
)

test('rejects unsupported modes through the shared executor classification', async () => {
    const runtime = createLocalRuntime({
        config: makeConfig(),
        browserManager: makeBrowserManager(),
        endpoints: makeEndpoints(),
    })

    await expect(runtime.producer.submit({ mode: 'nope' })).rejects.toMatchObject({
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
    })
})

test('propagates BROWSER_NOT_READY as a retryable 503', async () => {
    const runtime = createLocalRuntime({
        config: makeConfig(),
        browserManager: makeBrowserManager({
            getBrowser() {
                throw Object.assign(new Error('Browser is not ready'), {
                    code: 'BROWSER_NOT_READY',
                })
            },
        }),
        endpoints: makeEndpoints(),
    })

    await expect(runtime.producer.submit({ mode: 'source' })).rejects.toMatchObject({
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
    })
})

test('rejects an already-aborted request without executing it', async () => {
    const endpoints = makeEndpoints()
    const runtime = createLocalRuntime({
        config: makeConfig(),
        browserManager: makeBrowserManager(),
        endpoints,
    })
    const controller = new AbortController()
    controller.abort()

    await expect(runtime.producer.submit({ mode: 'source' }, {
        signal: controller.signal,
    })).rejects.toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(endpoints.getSource).not.toHaveBeenCalled()
})

test('pause and close make the runtime unavailable and release the browser', async () => {
    const browserManager = makeBrowserManager()
    const runtime = createLocalRuntime({
        config: makeConfig(),
        browserManager,
        endpoints: makeEndpoints(),
    })

    await runtime.pause()
    await expect(runtime.producer.submit({ mode: 'source' })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
    })
    expect(runtime.isReady()).toBe(false)

    await runtime.close()
    expect(browserManager.close).toHaveBeenCalledTimes(1)
})

test('snapshot satisfies the health state readiness contract', async () => {
    const runtime = createLocalRuntime({
        config: makeConfig(),
        browserManager: makeBrowserManager(),
        endpoints: makeEndpoints(),
    })
    await runtime.start()

    const health = createHealthState({ getRuntimeSnapshot: () => runtime.snapshot() })
    health.setHttpStarted(true)

    expect(health.isStarted()).toBe(true)
    expect(health.isReady()).toBe(true)
    expect(health.snapshot().runtime.redis.connected).toBe(true)
})
