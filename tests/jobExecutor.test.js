const { createJobExecutor } = require('../src/module/jobExecutor')

const MODES = [
    ['source', 'getSource', 'html', { source: 'html', code: 200 }],
    ['turnstile-min', 'solveTurnstileMin', 'token-1', { token: 'token-1', code: 200 }],
    ['turnstile-max', 'solveTurnstileMax', 'token-2', { token: 'token-2', code: 200 }],
    [
        'waf-session',
        'wafSession',
        { cookies: [], headers: {} },
        { cookies: [], headers: {}, code: 200 },
    ],
]

function createEndpoints() {
    return {
        getSource: jest.fn(),
        solveTurnstileMin: jest.fn(),
        solveTurnstileMax: jest.fn(),
        wafSession: jest.fn(),
    }
}

function createExecutor({ endpoints = createEndpoints(), browser = {} } = {}) {
    const getBrowser = jest.fn().mockReturnValue(browser)
    const executor = createJobExecutor({
        browserManager: { getBrowser },
        browserTimeoutMs: 60000,
        endpoints,
    })

    return { endpoints, executor, getBrowser }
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
