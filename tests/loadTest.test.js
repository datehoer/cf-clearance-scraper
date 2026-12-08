const {
    createHttpRequest,
    loadCliConfig,
    main,
    runLoad,
} = require('../scripts/loadTest')

function deferred() {
    let resolve
    const promise = new Promise(resolvePromise => {
        resolve = resolvePromise
    })
    return { promise, resolve }
}

test('never exceeds configured concurrency', async () => {
    let active = 0
    let peak = 0
    let calls = 0

    const summary = await runLoad({
        concurrency: 18,
        totalRequests: 36,
        request: async () => {
            calls += 1
            active += 1
            peak = Math.max(peak, active)
            await new Promise(setImmediate)
            active -= 1
            return { status: 200, durationMs: 1 }
        },
    })

    expect(calls).toBe(36)
    expect(peak).toBe(18)
    expect(summary).toMatchObject({
        started: 36,
        completed: 36,
        succeeded: 36,
        unexpected: 0,
        statuses: { 200: 36 },
        latencyMs: { count: 36, min: 1, max: 1, mean: 1, p50: 1, p95: 1, p99: 1 },
    })
})

test('keeps all workers occupied while work remains', async () => {
    const gate = deferred()
    let active = 0
    let peak = 0
    let started = 0

    const running = runLoad({
        concurrency: 4,
        totalRequests: 8,
        request: async () => {
            active += 1
            started += 1
            peak = Math.max(peak, active)
            if (started <= 4) await gate.promise
            active -= 1
            return { status: 204, durationMs: 2 }
        },
    })

    await new Promise(setImmediate)
    expect(started).toBe(4)
    expect(active).toBe(4)
    gate.resolve()
    await running

    expect(started).toBe(8)
    expect(peak).toBe(4)
})

test('collects failures and non-2xx responses without rejecting the run', async () => {
    const outcomes = [
        { status: 200, durationMs: 4 },
        { status: 503, durationMs: 9 },
        new Error('request contained a sensitive URL'),
        { status: 'invalid', durationMs: -1 },
    ]

    const summary = await runLoad({
        concurrency: 2,
        totalRequests: outcomes.length,
        request: async ({ requestNumber }) => {
            const outcome = outcomes[requestNumber - 1]
            if (outcome instanceof Error) throw outcome
            return outcome
        },
    })

    expect(summary).toMatchObject({
        started: 4,
        completed: 4,
        succeeded: 1,
        unexpected: 3,
        errors: 1,
        statuses: { 200: 1, 503: 1, invalid: 1, error: 1 },
    })
    expect(summary.latencyMs.count).toBe(4)
    expect(JSON.stringify(summary)).not.toContain('sensitive')
})

test('stops scheduling new requests after the duration deadline', async () => {
    let calls = 0

    const summary = await runLoad({
        concurrency: 3,
        totalRequests: 100,
        durationSeconds: 0.01,
        request: async () => {
            calls += 1
            await new Promise(resolve => setTimeout(resolve, 25))
            return { status: 200, durationMs: 25 }
        },
    })

    expect(calls).toBe(3)
    expect(summary.started).toBe(3)
    expect(summary.completed).toBe(3)
})

test.each([
    [{ concurrency: 0, totalRequests: 1, request: async () => ({ status: 200 }) }, 'concurrency'],
    [{ concurrency: 1.5, totalRequests: 1, request: async () => ({ status: 200 }) }, 'concurrency'],
    [{ concurrency: 1, totalRequests: -1, request: async () => ({ status: 200 }) }, 'totalRequests'],
    [{ concurrency: 1, durationSeconds: 0, request: async () => ({ status: 200 }) }, 'durationSeconds'],
    [{ concurrency: 1, totalRequests: 1 }, 'request'],
    [{ concurrency: 1, request: async () => ({ status: 200 }) }, 'totalRequests or durationSeconds'],
])('rejects invalid bounded-load options: %s', async (options, message) => {
    await expect(runLoad(options)).rejects.toThrow(message)
})

test('requiring the load module has no CLI or fetch side effects', () => {
    const originalFetch = global.fetch
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy

    jest.isolateModules(() => {
        require('../scripts/loadTest')
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    global.fetch = originalFetch
})

test('loads the documented CLI environment and validates unsafe input', () => {
    expect(loadCliConfig({
        LOAD_ENDPOINT: 'http://127.0.0.1:3000/cf-clearance-scraper',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_MODE: 'source',
        LOAD_CONCURRENCY: '18',
        LOAD_DURATION_SECONDS: '30',
        CLIENT_KEY: 'test-client-key',
    })).toEqual({
        endpoint: 'http://127.0.0.1:3000/cf-clearance-scraper',
        targetUrl: 'https://example.test/',
        mode: 'source',
        concurrency: 18,
        durationSeconds: 30,
        requestTimeoutMs: 260000,
        clientKey: 'test-client-key',
        siteKey: null,
    })

    expect(() => loadCliConfig({
        LOAD_ENDPOINT: 'file:///tmp/not-http',
        LOAD_TARGET_URL: 'https://example.test',
    })).toThrow('LOAD_ENDPOINT')
    expect(() => loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_CONCURRENCY: '0',
    })).toThrow('LOAD_CONCURRENCY')
    expect(loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_REQUEST_TIMEOUT_MS: '210000',
    }).requestTimeoutMs).toBe(210000)
    expect(() => loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_REQUEST_TIMEOUT_MS: '0',
    })).toThrow('LOAD_REQUEST_TIMEOUT_MS')
})

test('documented CLI environment rejects turnstile-min without a site key', () => {
    expect(() => loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_MODE: 'turnstile-min',
    })).toThrow('LOAD_SITE_KEY')
})

test('documented CLI environment rejects a blank turnstile-min site key', () => {
    expect(() => loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_MODE: 'turnstile-min',
        LOAD_SITE_KEY: '   ',
    })).toThrow('LOAD_SITE_KEY')
})

test('documented CLI environment includes a valid turnstile-min site key', () => {
    expect(loadCliConfig({
        LOAD_ENDPOINT: 'https://service.test/run',
        LOAD_TARGET_URL: 'https://example.test',
        LOAD_MODE: 'turnstile-min',
        LOAD_SITE_KEY: 'site-key-123',
    })).toMatchObject({
        mode: 'turnstile-min',
        siteKey: 'site-key-123',
    })
})

test('CLI HTTP request sends only the documented body and optional client-key header', async () => {
    const response = { status: 201, arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(0)) }
    const fetchImpl = jest.fn().mockResolvedValue(response)
    const signal = new AbortController().signal
    const timeoutSignal = jest.fn(() => signal)
    const request = createHttpRequest({
        endpoint: 'https://service.test/cf-clearance-scraper',
        targetUrl: 'https://target.test/',
        mode: 'source',
        clientKey: 'client-key',
        requestTimeoutMs: 200000,
        timeoutSignal,
        fetchImpl,
    })

    await expect(request()).resolves.toMatchObject({ status: 201, durationMs: expect.any(Number) })
    expect(fetchImpl).toHaveBeenCalledWith(
        'https://service.test/cf-clearance-scraper',
        {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-client-key': 'client-key',
            },
            body: JSON.stringify({ url: 'https://target.test/', mode: 'source' }),
            signal,
        },
    )
    expect(timeoutSignal).toHaveBeenCalledWith(200000)
    expect(response.arrayBuffer).toHaveBeenCalledTimes(1)
})

test('CLI turnstile-min request includes the configured site key', async () => {
    const response = { status: 200, arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(0)) }
    const fetchImpl = jest.fn().mockResolvedValue(response)
    const signal = new AbortController().signal
    const request = createHttpRequest({
        endpoint: 'https://service.test/cf-clearance-scraper',
        targetUrl: 'https://target.test/',
        mode: 'turnstile-min',
        siteKey: 'site-key-123',
        clientKey: null,
        requestTimeoutMs: 200000,
        timeoutSignal: () => signal,
        fetchImpl,
    })

    await request()

    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
        url: 'https://target.test/',
        mode: 'turnstile-min',
        siteKey: 'site-key-123',
    })
})

test('CLI prints a JSON summary and returns nonzero for unexpected responses', async () => {
    const print = jest.fn()
    const fetchImpl = jest.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 5))
        return { status: 503, arrayBuffer: async () => new ArrayBuffer(0) }
    })

    await expect(main({
        env: {
            LOAD_ENDPOINT: 'https://service.test/run',
            LOAD_TARGET_URL: 'https://example.test',
            LOAD_CONCURRENCY: '1',
            LOAD_DURATION_SECONDS: '0.001',
        },
        fetchImpl,
        print,
    })).resolves.toBe(1)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(print).toHaveBeenCalledTimes(1)
    expect(JSON.parse(print.mock.calls[0][0])).toMatchObject({
        completed: 1,
        unexpected: 1,
        statuses: { 503: 1 },
    })
})
