const { createLocalRuntime, DEFAULT_ENDPOINTS } = require('../src/queue/inProcessRuntime')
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

function makeEndpoints(result = '<html>') {
    return {
        ...DEFAULT_ENDPOINTS,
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

test('runs the native cfsolve engine without acquiring a browser', async () => {
    const path = require('node:path')
    const previous = process.env.CFSOLVE_BIN
    process.env.CFSOLVE_BIN = path.join(__dirname, 'fixtures', 'fakeCfsolve.js')
    try {
        const browserManager = makeBrowserManager({
            getBrowser: jest.fn(() => { throw new Error('browser must not be used') }),
        })
        const runtime = createLocalRuntime({ config: makeConfig(), browserManager, metrics: {} })

        const result = await runtime.producer.submit({
            mode: 'source',
            engine: 'cfsolve',
            url: 'https://example.test/jobs',
        })

        expect(result).toMatchObject({
            engine_used: 'cfsolve',
            code: 200,
            status: 200,
            finalUrl: 'https://example.test/jobs',
        })
        expect(browserManager.getBrowser).not.toHaveBeenCalled()
    } finally {
        if (previous === undefined) delete process.env.CFSOLVE_BIN
        else process.env.CFSOLVE_BIN = previous
    }
})

test('falls back to the browser source path once when the native engine fails', async () => {
    const path = require('node:path')
    const previousBin = process.env.CFSOLVE_BIN
    process.env.CFSOLVE_BIN = path.join(__dirname, 'fixtures', 'fakeCfsolveRejected.js')
    const lines = []
    try {
        const endpoints = makeEndpoints('<html>browser</html>')
        const runtime = createLocalRuntime({
            config: makeConfig({ timeouts: { requestMs: 5000, sourceRequestMs: 5000 }, queue: { maxWaiting: 4 } }),
            browserManager: makeBrowserManager(),
            endpoints,
            logger: { info: entry => lines.push(entry) },
        })

        const result = await runtime.producer.submit({
            mode: 'source',
            engine: 'cfsolve',
            url: 'https://example.test/jobs',
        })

        expect(result).toMatchObject({
            source: '<html>browser</html>',
            engine_used: 'browser',
            fallback: { from: 'cfsolve', to: 'browser', attempted: true,
                error: { errorCode: 'CFSOLVE_REJECTED' } },
        })
        expect(endpoints.getSource).toHaveBeenCalledTimes(1)
        expect(lines.map(entry => entry.event)).toEqual([
            'cfsolve_fallback_started',
            'cfsolve_fallback_finished',
        ])
    } finally {
        if (previousBin === undefined) delete process.env.CFSOLVE_BIN
        else process.env.CFSOLVE_BIN = previousBin
    }
})

test('routes the AWS WAF VM engine through its own slots without a browser', async () => {
    const endpoints = {
        ...DEFAULT_ENDPOINTS,
        awsWafVmSession: jest.fn(async () => ({
            cookies: [{ name: 'aws-waf-token', value: 'token' }],
            headers: { 'user-agent': 'fixture' },
        })),
    }
    const browserManager = makeBrowserManager({
        getBrowser: jest.fn(() => { throw new Error('browser must not be used') }),
    })
    const runtime = createLocalRuntime({
        config: makeConfig({ queue: { maxWaiting: 4, vmWorkerConcurrency: 1 } }),
        browserManager,
        endpoints,
    })

    const result = await runtime.producer.submit({
        mode: 'waf-session',
        engine: 'vm',
        url: 'https://example.test/api/verify',
    })

    expect(result).toMatchObject({ engine_used: 'vm', code: 200 })
    expect(endpoints.awsWafVmSession).toHaveBeenCalledTimes(1)
    expect(browserManager.getBrowser).not.toHaveBeenCalled()
})
