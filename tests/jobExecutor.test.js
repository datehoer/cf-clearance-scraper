const { createJobExecutor } = require('../src/module/jobExecutor')

test.each(['turnstile-min', 'turnstile-max'])('wires %s diagnostics to metrics without a logger', async mode => {
    const metrics = { observeTokenExecution: jest.fn() }
    const diagnostics = { stage: 'completed', tokenWaitMs: 25 }
    const endpoint = jest.fn(async (_data, lifecycle) => {
        lifecycle.onDiagnostics(diagnostics)
        lifecycle.onDiagnostics(diagnostics)
        return 'fixture-token'
    })
    const executor = createJobExecutor({ browserManager: { getBrowser: () => ({}) },
        browserTimeoutMs: 60000, metrics,
        endpoints: { solveTurnstileMin: endpoint, solveTurnstileMax: endpoint } })
    await expect(executor.execute({ mode }, { attempt: 2 })).resolves.toEqual({ token: 'fixture-token', code: 200 })
    expect(metrics.observeTokenExecution).toHaveBeenCalledTimes(1)
    expect(metrics.observeTokenExecution).toHaveBeenCalledWith({ ...diagnostics, mode, attempt: 2 })
})

test('a failing metrics observer does not affect the token or diagnostic log', async () => {
    const logger = { info: jest.fn() }
    const executor = createJobExecutor({ browserManager: { getBrowser: () => ({}) },
        browserTimeoutMs: 60000, logger,
        metrics: { observeTokenExecution: () => { throw new Error('metrics unavailable') } },
        endpoints: { solveTurnstileMin: async (_data, lifecycle) => {
            lifecycle.onDiagnostics({ stage: 'completed' })
            return 'fixture-token'
        } } })
    await expect(executor.execute({ mode: 'turnstile-min' })).resolves.toMatchObject({ token: 'fixture-token' })
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'token_execution_finished', outcome: 'success' }))
})

test('a failing logger does not suppress metrics or affect the token', async () => {
    const metrics = { observeTokenExecution: jest.fn() }
    const executor = createJobExecutor({ browserManager: { getBrowser: () => ({}) },
        browserTimeoutMs: 60000, metrics,
        logger: { info: () => { throw new Error('writer unavailable') } },
        endpoints: { solveTurnstileMin: async (_data, lifecycle) => {
            lifecycle.onDiagnostics({ stage: 'completed' })
            return 'fixture-token'
        } } })
    await expect(executor.execute({ mode: 'turnstile-min' })).resolves.toMatchObject({ token: 'fixture-token' })
    expect(metrics.observeTokenExecution).toHaveBeenCalledTimes(1)
})

const MODES = [
    ['source', 'getSource', { source: 'html', code: 410, status: 410, finalUrl: 'https://example.com/gone' }, { source: 'html', code: 410, status: 410, finalUrl: 'https://example.com/gone' }],
    ['turnstile-min', 'solveTurnstileMin', 'token-1', { token: 'token-1', code: 200 }],
    ['turnstile-max', 'solveTurnstileMax', 'token-2', { token: 'token-2', code: 200 }],
    [
        'waf-session',
        'wafSession',
        { cookies: [], headers: {} },
        { cookies: [], headers: {}, engine_used: 'browser', code: 200 },
    ],
]

function createEndpoints() {
    return {
        getSource: jest.fn(),
        solveTurnstileMin: jest.fn(),
        solveTurnstileMax: jest.fn(),
        wafSession: jest.fn(),
        awsWafVmSession: jest.fn(),
    }
}

function createExecutor({
    endpoints = createEndpoints(),
    browser = {},
    browserReady = true,
} = {}) {
    const getBrowser = jest.fn().mockReturnValue(browser)
    const isReady = jest.fn().mockReturnValue(browserReady)
    const executor = createJobExecutor({
        browserManager: { getBrowser, isReady },
        browserTimeoutMs: 60000,
        endpoints,
    })

    return { endpoints, executor, getBrowser, isReady }
}

async function rejectionOf(promise) {
    try {
        await promise
        throw new Error('Expected promise to reject')
    } catch (error) {
        return error
    }
}

test.each(MODES)(
    'dispatches %s through only %s',
    async (mode, dependency, returned, expected) => {
        const endpoints = createEndpoints()
        endpoints[dependency].mockResolvedValue(returned)
        const browser = {}
        const { executor, getBrowser } = createExecutor({ endpoints, browser })
        const signal = new AbortController().signal
        const jobData = { mode, url: 'https://example.com' }

        await expect(executor.execute(jobData, { signal })).resolves.toEqual(expected)

        expect(getBrowser).toHaveBeenCalledTimes(1)
        expect(endpoints[dependency]).toHaveBeenCalledTimes(1)
        expect(endpoints[dependency]).toHaveBeenCalledWith(
            expect.objectContaining({ mode }),
            { browser, signal: expect.any(AbortSignal), timeoutMs: 60000 },
        )
        expect(endpoints[dependency].mock.calls[0][1].signal).toBe(signal)
        for (const [name, endpoint] of Object.entries(endpoints)) {
            if (name !== dependency) expect(endpoint).not.toHaveBeenCalled()
        }
    },
)

test('dispatches waf-session engine=vm without acquiring Chromium', async () => {
    const endpoints = createEndpoints()
    endpoints.awsWafVmSession.mockResolvedValue({
        cookies: [{ name: 'aws-waf-token', value: 'token' }],
        headers: { 'user-agent': 'test-agent' },
    })
    const { executor, getBrowser } = createExecutor({ endpoints, browserReady: false })
    const signal = new AbortController().signal

    await expect(executor.execute({
        mode: 'waf-session', engine: 'vm', url: 'https://example.com',
    }, { signal })).resolves.toEqual({
        cookies: [{ name: 'aws-waf-token', value: 'token' }],
        headers: { 'user-agent': 'test-agent' },
        engine_used: 'vm',
        code: 200,
    })

    expect(getBrowser).not.toHaveBeenCalled()
    expect(endpoints.awsWafVmSession).toHaveBeenCalledWith(
        expect.objectContaining({ engine: 'vm' }),
        { signal, timeoutMs: 60000 },
    )
    expect(endpoints.wafSession).not.toHaveBeenCalled()
})

test.each([
    { label: 'browser manager', throwFromBrowser: true },
    { label: 'endpoint', throwFromBrowser: false },
])('normalizes code-only BROWSER_NOT_READY from $label', async ({ throwFromBrowser }) => {
    const browserNotReady = Object.assign(new Error('Browser is not ready'), {
        code: 'BROWSER_NOT_READY',
    })
    const endpoints = createEndpoints()
    const getBrowser = throwFromBrowser
        ? jest.fn(() => { throw browserNotReady })
        : jest.fn().mockReturnValue({})
    if (!throwFromBrowser) endpoints.getSource.mockRejectedValue(browserNotReady)
    const executor = createJobExecutor({
        browserManager: { getBrowser },
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).toBe(browserNotReady)
    expect(error).toMatchObject({
        message: 'Browser is not ready',
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
    })
    expect(getBrowser).toHaveBeenCalledTimes(1)
    expect(endpoints.getSource).toHaveBeenCalledTimes(throwFromBrowser ? 0 : 1)
    for (const [name, endpoint] of Object.entries(endpoints)) {
        if (name !== 'getSource') expect(endpoint).not.toHaveBeenCalled()
    }
})

test.each([
    {
        label: 'own statusCode only',
        createError: () => Object.assign(new Error('partial status'), {
            code: 'BROWSER_NOT_READY',
            statusCode: 409,
        }),
    },
    {
        label: 'own retryable only',
        createError: () => Object.assign(new Error('partial retryable'), {
            code: 'BROWSER_NOT_READY',
            retryable: false,
        }),
    },
    {
        label: 'inherited code',
        createError: () => {
            const error = new Error('inherited browser code')
            const prototype = Object.create(Error.prototype)
            prototype.code = 'BROWSER_NOT_READY'
            Object.setPrototypeOf(error, prototype)
            return error
        },
    },
    {
        label: 'own undefined classification fields',
        createError: () => Object.assign(new Error('undefined classification'), {
            code: 'BROWSER_NOT_READY',
            statusCode: undefined,
            retryable: undefined,
        }),
    },
])('does not normalize partial BROWSER_NOT_READY with $label', async ({ createError }) => {
    const partialError = createError()
    const descriptorsBefore = Object.getOwnPropertyDescriptors(partialError)
    const prototypeBefore = Object.getPrototypeOf(partialError)
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(partialError)
    const { executor } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).not.toBe(partialError)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: partialError,
    })
    expect(Object.getOwnPropertyDescriptors(partialError)).toEqual(descriptorsBefore)
    expect(Object.getPrototypeOf(partialError)).toBe(prototypeBefore)
    expect(endpoints.getSource).toHaveBeenCalledTimes(1)
})

test('retries an unknown endpoint failure when the manager becomes not ready after acquisition', async () => {
    const targetError = new Error('Protocol error (Runtime.callFunctionOn): Target closed')
    const browser = {}
    let browserReady = true
    const browserManager = {
        getBrowser: jest.fn().mockReturnValue(browser),
        isReady: jest.fn(() => browserReady),
    }
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async () => {
        browserReady = false
        throw targetError
    })
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(browser.connected).toBeUndefined()
    expect(browserReady).toBe(false)
    expect(browserManager.isReady).toHaveBeenCalledTimes(1)
    expect(error).not.toBe(targetError)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
        message: 'Browser is not ready',
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause: targetError,
    })
    expect(Object.getOwnPropertyDescriptor(error, 'cause')).toMatchObject({
        value: targetError,
        enumerable: false,
    })
    expect(Object.keys(error)).not.toContain('cause')
    expect(JSON.stringify(error)).not.toContain(targetError.message)
})

test.each([
    ['captured browser isConnected', 'browser'],
    ['browser manager isReady', 'manager'],
])('keeps the original endpoint failure when the %s throws', async (_label, throwFrom) => {
    const endpointError = new Error('endpoint failed')
    const inspectionError = new Error('readiness inspection failed')
    const browser = {}
    let readConnected
    if (throwFrom === 'browser') {
        readConnected = jest.fn(() => { throw inspectionError })
        browser.isConnected = readConnected
    } else {
        browser.connected = true
    }
    const isReady = throwFrom === 'manager'
        ? jest.fn(() => { throw inspectionError })
        : jest.fn().mockReturnValue(true)
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(endpointError)
    const executor = createJobExecutor({
        browserManager: {
            getBrowser: jest.fn().mockReturnValue(browser),
            isReady,
        },
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    if (readConnected) expect(readConnected).toHaveBeenCalledTimes(1)
    expect(isReady).toHaveBeenCalledTimes(1)
    expect(error).not.toBe(endpointError)
    expect(error).not.toBe(inspectionError)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: endpointError,
    })
})

test.each([
    ['undefined', undefined],
    ['null', null],
    ['zero', 0],
])('does not treat manager readiness %s as false', async (_label, readiness) => {
    const endpointError = new Error('endpoint failed')
    const browserManager = {
        getBrowser: jest.fn().mockReturnValue({}),
        isReady: jest.fn().mockReturnValue(readiness),
    }
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(endpointError)
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(browserManager.isReady).toHaveBeenCalledTimes(1)
    expect(error).not.toBe(endpointError)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: endpointError,
    })
})

test('uses the acquired browser handle when the manager reconnects before endpoint rejection', async () => {
    const targetError = new Error('Protocol error (Page.navigate): Session closed')
    const oldBrowser = { connected: true, isConnected() { return this.connected } }
    const newBrowser = { connected: true }
    let currentBrowser = oldBrowser
    const browserManager = {
        getBrowser: jest.fn(() => currentBrowser),
        isReady: jest.fn(() => currentBrowser.connected === true),
    }
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async (_jobData, { browser }) => {
        expect(browser).toBe(oldBrowser)
        oldBrowser.connected = false
        currentBrowser = newBrowser
        throw targetError
    })
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(currentBrowser).toBe(newBrowser)
    expect(oldBrowser.connected).toBe(false)
    expect(browserManager.isReady()).toBe(true)
    expect(error).not.toBe(targetError)
    expect(error).toMatchObject({
        message: 'Browser is not ready',
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause: targetError,
    })
})

test('does not classify a closed page as an unavailable browser while it remains ready', async () => {
    const targetClosed = Object.assign(new Error('Target page, context or browser has been closed'), { name: 'TargetClosedError' })
    const browser = { connected: true, isConnected() { return this.connected } }
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(targetClosed)
    const { executor, isReady } = createExecutor({ endpoints, browser })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(browser.connected).toBe(true)
    expect(isReady).toHaveBeenCalledTimes(1)
    expect(targetClosed).toBeInstanceOf(Error)
    expect(targetClosed.name).toBe('TargetClosedError')
    expect(error).not.toBe(targetClosed)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: targetClosed,
    })
})

test('preserves a classified browser timeout after the acquired browser disconnects', async () => {
    const timeoutError = Object.assign(new Error('Browser operation timed out'), {
        code: 'BROWSER_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    const browser = { connected: true, isConnected() { return this.connected } }
    const endpoints = createEndpoints()
    endpoints.getSource.mockImplementation(async () => {
        browser.connected = false
        throw timeoutError
    })
    const { executor, isReady } = createExecutor({
        endpoints,
        browser,
        browserReady: false,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(browser.connected).toBe(false)
    expect(error).toBe(timeoutError)
    expect(error).toMatchObject({
        code: 'BROWSER_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(isReady).not.toHaveBeenCalled()
})

test('sanitizes an unknown browser acquisition failure even when the manager is not ready', async () => {
    const acquisitionError = new Error('browser manager internal failure')
    const endpoints = createEndpoints()
    const browserManager = {
        getBrowser: jest.fn(() => { throw acquisitionError }),
        isReady: jest.fn().mockReturnValue(false),
    }
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: 60000,
        endpoints,
    })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).not.toBe(acquisitionError)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: acquisitionError,
    })
    expect(browserManager.isReady).not.toHaveBeenCalled()
    expect(endpoints.getSource).not.toHaveBeenCalled()
})

test('preserves a fully classified endpoint Error', async () => {
    const classifiedError = Object.assign(new Error('browser temporarily unavailable'), {
        code: 'BROWSER_BUSY',
        statusCode: 503,
        retryable: true,
    })
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(classifiedError)
    const { executor } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).toBe(classifiedError)
    expect(error).toMatchObject({
        message: 'browser temporarily unavailable',
        code: 'BROWSER_BUSY',
        statusCode: 503,
        retryable: true,
    })
})

test.each([
    new Error('internal connection details'),
    'non-error rejection',
])('classifies an unknown endpoint failure without exposing it: %#', async thrown => {
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(thrown)
    const { executor } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
        message: 'Browser job execution failed',
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause: thrown,
    })
})

test('keeps an unknown failure cause out of enumerable and JSON output', async () => {
    const rejected = { secret: 'must-not-be-serialized' }
    const endpoints = createEndpoints()
    endpoints.getSource.mockRejectedValue(rejected)
    const { executor } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode: 'source', url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error.cause).toBe(rejected)
    expect(Object.keys(error)).not.toContain('cause')
    expect(JSON.stringify(error)).not.toContain('cause')
    expect(JSON.stringify(error)).not.toContain(rejected.secret)
    expect(JSON.parse(JSON.stringify(error))).toEqual({
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
    })
})

test.each([
    'not-a-mode',
    'constructor',
    'toString',
    '__proto__',
])('rejects unsupported mode %s without acquiring a browser', async mode => {
    const endpoints = createEndpoints()
    const { executor, getBrowser } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode, url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
        message: `Unsupported job mode: ${mode}`,
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
    })
    expect(getBrowser).not.toHaveBeenCalled()
    for (const endpoint of Object.values(endpoints)) {
        expect(endpoint).not.toHaveBeenCalled()
    }
})

test.each([
    { label: 'array', mode: ['source'] },
    { label: 'boxed string', mode: new String('source') },
    { label: 'symbol', mode: Symbol('source') },
    { label: 'coercible object', mode: { toString: () => 'source' } },
    {
        label: 'throwing object',
        mode: {
            toString() {
                throw new Error('mode coercion must not escape')
            },
        },
    },
])('rejects non-string mode $label without coercion', async ({ mode }) => {
    const endpoints = createEndpoints()
    const { executor, getBrowser } = createExecutor({ endpoints })

    const error = await rejectionOf(executor.execute(
        { mode, url: 'https://example.com' },
        { signal: new AbortController().signal },
    ))

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
        message: 'Unsupported job mode',
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
    })
    expect(getBrowser).not.toHaveBeenCalled()
    for (const endpoint of Object.values(endpoints)) {
        expect(endpoint).not.toHaveBeenCalled()
    }
})
