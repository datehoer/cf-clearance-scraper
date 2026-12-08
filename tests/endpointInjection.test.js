jest.mock('../src/module/browserConnection', () => ({ createBrowserPage: context => context.newPage() }))
const { EventEmitter } = require('events')

const getSource = require('../src/endpoints/getSource')
const solveTurnstileMin = require('../src/endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../src/endpoints/solveTurnstile.max')
const wafSession = require('../src/endpoints/wafSession')

function browserWith(page) {
    const context = {
        close: jest.fn().mockResolvedValue(),
        newPage: jest.fn().mockResolvedValue(page),
        cookies: page.cookies,
    }
    const browser = {
        newContext: jest.fn().mockResolvedValue(context),
    }

    return { browser, context }
}

function eventPage(methods = {}) {
    const page = Object.assign(new EventEmitter(), { close: jest.fn().mockResolvedValue() }, methods)
    page.waitForResponse = jest.fn(predicate => new Promise(resolve => {
        const listener = response => {
            if (!predicate(response)) return
            page.off('response', listener)
            resolve(response)
        }
        page.on('response', listener)
    }))
    page.waitForLoadState = jest.fn().mockResolvedValue()
    page.route = jest.fn(async (_pattern, handler) => {
        page.on('request', request => handler({
            request: () => request, fulfill: request.respond, continue: request.continue,
        }))
    })
    return page
}

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })

    return { promise, resolve, reject }
}

function settle(promise) {
    return promise.then(
        value => ({ status: 'fulfilled', value }),
        reason => ({ status: 'rejected', reason }),
    )
}

async function expectErrorMessage(promise, message) {
    try {
        await promise
        throw new Error('Expected endpoint to reject')
    } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect(error.message).toBe(message)
    }
}

test('validates source url before creating a browser context', async () => {
    const { browser } = browserWith({})

    await expectErrorMessage(
        getSource({}, { browser, timeoutMs: 1000 }),
        'Missing url parameter',
    )

    expect(browser.newContext).not.toHaveBeenCalled()
})

test('max mode classifies native navigation timeouts in diagnostics without changing the thrown error', async () => {
    const error = Object.assign(new Error('navigation timeout'), { name: 'TimeoutError' })
    const page = eventPage({ goto: jest.fn().mockRejectedValue(error) })
    const { browser, context } = browserWith(page)
    const onDiagnostics = jest.fn()
    await expect(solveTurnstileMax({ url: 'https://turnstile.example' }, {
        browser, timeoutMs: 1000, onDiagnostics,
    })).rejects.toBe(error)
    expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ stage: 'navigation', errorCode: 'BROWSER_TIMEOUT' }))
    expect(error).not.toHaveProperty('code')
    expect(error).not.toHaveProperty('retryable')
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('substitutes the site key and returns a validated min Turnstile token', async () => {
    const url = 'https://turnstile.example'
    const siteKey = 'test-site-key'
    const timeoutMs = 43210
    const request = {
        url: () => url,
        resourceType: () => 'document',
        respond: jest.fn().mockResolvedValue(),
        continue: jest.fn().mockResolvedValue(),
    }
    const page = eventPage({
        authenticate: jest.fn().mockResolvedValue(),
        setRequestInterception: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('valid-min-token'),
    })
    page.goto = jest.fn().mockImplementation(async () => {
        page.emit('request', request)
    })
    const { browser, context } = browserWith(page)

    await expect(solveTurnstileMin(
        {
            url,
            siteKey,
            proxy: {
                host: 'proxy.example',
                port: 3128,
                username: 'user',
                password: 'pass',
            },
        },
        { browser, timeoutMs },
    )).resolves.toBe('valid-min-token')

    expect(request.respond).toHaveBeenCalledWith(expect.objectContaining({
        status: 200,
        contentType: 'text/html',
        body: expect.stringContaining(siteKey),
    }))
    expect(request.continue).not.toHaveBeenCalled()
    expect(browser.newContext).toHaveBeenCalledWith({ proxy: { server: 'http://proxy.example:3128', username: 'user', password: 'pass' } })
    expect(page.waitForSelector).toHaveBeenCalledWith(
        '[name="cf-response"]',
        { state: 'attached', timeout: expect.any(Number) },
    )
    expect(page.goto).toHaveBeenCalledWith(url, {
        waitUntil: 'commit',
        timeout: expect.any(Number),
    })
    for (const [, options] of [...page.goto.mock.calls, ...page.waitForSelector.mock.calls]) {
        expect(options.timeout).toBeGreaterThan(0)
        expect(options.timeout).toBeLessThanOrEqual(timeoutMs)
    }
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('renders the caller action in the minimal widget and escapes script data', async () => {
    const url = 'https://turnstile.example/'
    const request = {
        url: () => url,
        resourceType: () => 'document',
        respond: jest.fn().mockResolvedValue(),
        continue: jest.fn().mockResolvedValue(),
    }
    const page = eventPage({
        waitForSelector: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('valid-min-token'),
    })
    page.goto = jest.fn(async () => { page.emit('request', request) })
    const { browser, context } = browserWith(page)
    const siteKey = "key'</script><script>unexpected()</script>"

    await expect(solveTurnstileMin(
        { url, siteKey, action: 'portal' },
        { browser, timeoutMs: 1000 },
    )).resolves.toBe('valid-min-token')

    const body = request.respond.mock.calls[0][0].body
    const options = body.match(/const widgetOptions = (.+);/u)
    expect(options).not.toBeNull()
    expect(JSON.parse(options[1])).toEqual({ sitekey: siteKey, action: 'portal' })
    expect(body).not.toContain('</script><script>unexpected()')
    expect(body).toContain('...widgetOptions,')
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('accounts separately for SDK loading and token waiting within the remaining lifecycle budget', async () => {
    jest.useFakeTimers()
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
    const page = eventPage({
        goto: jest.fn(() => delay(100)),
        waitForSelector: jest.fn(selector => delay(selector === 'html[data-turnstile-ready="true"]' ? 350 : 100)),
        evaluate: jest.fn().mockResolvedValue('valid-min-token'),
    })
    const { browser, context } = browserWith(page)
    browser.newContext.mockImplementation(async () => { await delay(250); return context })
    const onDiagnostics = jest.fn()
    try {
        const result = solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
            browser, timeoutMs: 1000, onDiagnostics,
        })
        await jest.advanceTimersByTimeAsync(900)
        await expect(result).resolves.toBe('valid-min-token')
        expect(page.goto).toHaveBeenCalledWith('https://turnstile.example', { waitUntil: 'commit', timeout: 750 })
        expect(page.waitForSelector.mock.calls).toEqual([
            ['html[data-turnstile-ready="true"]', { state: 'attached', timeout: 650 }],
            ['[name="cf-response"]', { state: 'attached', timeout: 300 }],
        ])
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'completed', navigationMs: 100, scriptLoadMs: 350, tokenWaitMs: 100, totalMs: 800,
        }))
        expect(context.close).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test.each(['script_load', 'token_wait'])('bounds a stalled %s phase and reports its duration', async stage => {
    jest.useFakeTimers()
    let rejectWait
    const page = eventPage({
        goto: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn(selector => {
            if (stage === 'token_wait' && selector === 'html[data-turnstile-ready="true"]') return Promise.resolve()
            return new Promise((_resolve, reject) => { rejectWait = reject })
        }),
    })
    const { browser, context } = browserWith(page)
    context.close.mockImplementation(async () => { rejectWait(new Error('Target page has been closed')) })
    const onDiagnostics = jest.fn()
    try {
        const outcome = settle(solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
            browser, timeoutMs: 1000, cleanupTimeoutMs: 100, onDiagnostics,
        }))
        await jest.advanceTimersByTimeAsync(1000)
        expect(await outcome).toMatchObject({ status: 'rejected', reason: { code: 'BROWSER_TIMEOUT', retryable: true } })
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage, [stage === 'script_load' ? 'scriptLoadMs' : 'tokenWaitMs']: 1000, totalMs: 1000,
        }))
        expect(context.close).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('classifies an exhausted phase timeout as retryable even before the lifecycle timer fires', async () => {
    const page = eventPage({
        goto: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn().mockRejectedValue(Object.assign(new Error('private timeout detail'), { name: 'TimeoutError' })),
    })
    const { browser, context } = browserWith(page)
    await expect(solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
        browser, timeoutMs: 1000,
    })).rejects.toMatchObject({ code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true })
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('ends missing SDK readiness after 30 seconds and releases the browser context', async () => {
    jest.useFakeTimers()
    const page = eventPage({
        goto: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn((_selector, { timeout }) => new Promise((_resolve, reject) => {
            setTimeout(() => reject(Object.assign(new Error('SDK not ready'), { name: 'TimeoutError' })), timeout)
        })),
    })
    const { browser, context } = browserWith(page)
    const onDiagnostics = jest.fn()
    const outcome = settle(solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
        browser, timeoutMs: 60000, cleanupTimeoutMs: 100, onDiagnostics,
    }))
    let result
    void outcome.then(value => { result = value })
    try {
        await jest.advanceTimersByTimeAsync(30001)
        expect(result).toMatchObject({
            status: 'rejected', reason: { code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true },
        })
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'script_load', scriptLoadMs: 30000, totalMs: 30000,
        }))
        expect(context.close).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        await jest.advanceTimersByTimeAsync(60000)
        await outcome
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('allows a late SDK and token wait beyond 30 seconds within the shared browser deadline', async () => {
    jest.useFakeTimers()
    const page = eventPage({
        goto: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn(selector => new Promise(resolve => {
            setTimeout(resolve, selector === 'html[data-turnstile-ready="true"]' ? 23800 : 35000)
        })),
        evaluate: jest.fn().mockResolvedValue('valid-late-sdk-token'),
    })
    const { browser, context } = browserWith(page)
    const onDiagnostics = jest.fn()
    try {
        const outcome = settle(solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
            browser, timeoutMs: 60000, cleanupTimeoutMs: 100, onDiagnostics,
        }))
        await jest.advanceTimersByTimeAsync(58800)
        expect(await outcome).toEqual({ status: 'fulfilled', value: 'valid-late-sdk-token' })
        expect(page.waitForSelector).toHaveBeenNthCalledWith(2, '[name="cf-response"]', {
            state: 'attached', timeout: 36200,
        })
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'completed', scriptLoadMs: 23800, tokenWaitMs: 35000, totalMs: 58800,
        }))
        expect(context.close).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('limits SDK loading to the browser budget left after navigation', async () => {
    jest.useFakeTimers()
    const page = eventPage({
        goto: jest.fn(() => new Promise(resolve => setTimeout(resolve, 2000))),
        waitForSelector: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('valid-short-budget-token'),
    })
    const { browser, context } = browserWith(page)
    try {
        const outcome = solveTurnstileMin({ url: 'https://turnstile.example', siteKey: 'fixture-key' }, {
            browser, timeoutMs: 10000, cleanupTimeoutMs: 100,
        })
        await jest.advanceTimersByTimeAsync(2000)
        await expect(outcome).resolves.toBe('valid-short-budget-token')
        expect(page.waitForSelector).toHaveBeenNthCalledWith(1, 'html[data-turnstile-ready="true"]', {
            state: 'attached', timeout: 8000,
        })
        expect(context.close).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

async function expectMinRequestFailure(request, expectedError) {
    jest.useFakeTimers()
    const listenerReady = deferred()
    const selector = deferred()
    const page = eventPage({
        setRequestInterception: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn().mockReturnValue(selector.promise),
        evaluate: jest.fn().mockResolvedValue('valid-min-token'),
    })
    page.goto = jest.fn().mockImplementation(async () => {
        listenerReady.resolve(page.listeners('request')[0])
    })
    const { browser, context } = browserWith(page)
    let outcome

    try {
        outcome = settle(solveTurnstileMin(
            { url: 'https://turnstile.example', siteKey: 'test-site-key' },
            { browser, timeoutMs: 25 },
        ))
        let result
        void outcome.then(value => { result = value })
        const listener = await listenerReady.promise

        await Promise.resolve(listener(request)).catch(() => {})
        await jest.advanceTimersByTimeAsync(0)

        expect(result).toBeDefined()
        expect(result.status).toBe('rejected')
        expect(result.reason).toBe(expectedError)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        await jest.advanceTimersByTimeAsync(25)
        if (outcome) await outcome
        selector.resolve()
        await jest.advanceTimersByTimeAsync(0)
        jest.clearAllTimers()
        jest.useRealTimers()
    }
}

test('propagates a matching min Turnstile request response failure', async () => {
    const responseError = new Error('request response failed')
    const request = {
        url: () => 'https://turnstile.example',
        resourceType: () => 'document',
        respond: jest.fn().mockRejectedValue(responseError),
        continue: jest.fn().mockResolvedValue(),
    }

    await expectMinRequestFailure(request, responseError)

    expect(request.respond).toHaveBeenCalledTimes(1)
    expect(request.continue).not.toHaveBeenCalled()
})

test('propagates a nonmatching min Turnstile request continuation failure', async () => {
    const continuationError = new Error('request continuation failed')
    const request = {
        url: () => 'https://assets.example/script.js',
        resourceType: () => 'script',
        respond: jest.fn().mockResolvedValue(),
        continue: jest.fn().mockRejectedValue(continuationError),
    }

    await expectMinRequestFailure(request, continuationError)

    expect(request.respond).not.toHaveBeenCalled()
    expect(request.continue).toHaveBeenCalledTimes(1)
})

test('observes a late min Turnstile listener rejection after token success', async () => {
    const listenerReady = deferred()
    const lateError = new Error('late request response failed')
    const page = eventPage({
        setRequestInterception: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('valid-min-token'),
    })
    page.goto = jest.fn().mockImplementation(async () => {
        listenerReady.resolve(page.listeners('request')[0])
    })
    const { browser, context } = browserWith(page)
    const endpointResult = solveTurnstileMin(
        { url: 'https://turnstile.example', siteKey: 'test-site-key' },
        { browser, timeoutMs: 1000 },
    )
    const listener = await listenerReady.promise

    await expect(endpointResult).resolves.toBe('valid-min-token')
    await Promise.resolve(listener({
        url: () => 'https://turnstile.example',
        resourceType: () => 'document',
        respond: jest.fn().mockRejectedValue(lateError),
    }))
    await Promise.resolve()

    expect(context.close).toHaveBeenCalledTimes(1)
})

test('requires a min Turnstile site key before creating a browser context', async () => {
    const { browser } = browserWith({})

    await expectErrorMessage(
        solveTurnstileMin(
            { url: 'https://turnstile.example' },
            { browser, timeoutMs: 1000 },
        ),
        'Missing siteKey parameter',
    )

    expect(browser.newContext).not.toHaveBeenCalled()
})

test('rejects an invalid min Turnstile token with the existing message', async () => {
    const page = eventPage({
        setRequestInterception: jest.fn().mockResolvedValue(),
        goto: jest.fn().mockResolvedValue(),
        waitForSelector: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('short'),
    })
    const { browser, context } = browserWith(page)

    await expectErrorMessage(
        solveTurnstileMin(
            { url: 'https://turnstile.example', siteKey: 'test-site-key' },
            { browser, timeoutMs: 1000 },
        ),
        'Failed to get token',
    )

    expect(context.close).toHaveBeenCalledTimes(1)
})

test('reads a validated max Turnstile token from the page main world', async () => {
    const url = 'https://turnstile.example'
    const timeoutMs = 43210
    const page = eventPage({
        goto: jest.fn().mockResolvedValue(),
        evaluate: jest.fn().mockResolvedValue('valid-max-token'),
    })
    const { browser, context } = browserWith(page)

    await expect(solveTurnstileMax(
        { url },
        { browser, timeoutMs },
    )).resolves.toBe('valid-max-token')

    expect(page.evaluate).toHaveBeenCalledWith(expect.stringMatching(/^mw:/u))
    expect(page.goto).toHaveBeenCalledWith(url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
    })
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('returns WAF cookies and filtered headers with discovered accept language', async () => {
    const url = 'https://waf.example/challenge'
    const timeoutMs = 43210
    const originalHeaders = {
        accept: '*/*',
        'accept-encoding': 'gzip',
        'content-length': '123',
        'content-type': 'text/html',
        'user-agent': 'browser-agent',
    }
    const request = {
        continue: jest.fn().mockResolvedValue(),
        allHeaders: jest.fn().mockReturnValue({ ...originalHeaders }),
    }
    const response = {
        status: () => 200,
        url: () => url,
        request: () => request,
    }
    const page = eventPage({
        evaluate: jest.fn().mockResolvedValue(false).mockResolvedValueOnce('en-US,en;q=0.9'),
        setRequestInterception: jest.fn().mockResolvedValue(),
        cookies: jest.fn().mockResolvedValue([{ name: 'cf_clearance', value: 'cookie' }]),
    })
    page.goto = jest.fn().mockImplementation(async () => {
        page.emit('request', request)
        page.emit('response', response)
    })
    const { browser, context } = browserWith(page)

    await expect(wafSession(
        { url },
        { browser, timeoutMs },
    )).resolves.toEqual({
        cookies: [{ name: 'cf_clearance', value: 'cookie' }],
        headers: {
            'user-agent': 'browser-agent',
            'accept-language': 'en-US,en;q=0.9',
        },
    })

    expect(page.evaluate).toHaveBeenCalledTimes(2)
    expect(request.continue).not.toHaveBeenCalled()
    expect(page.goto).toHaveBeenCalledWith(url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
    })
    expect(context.close).toHaveBeenCalledTimes(1)
})

test.each([
    ['source', getSource, { url: 'https://example.test' }, {
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
    ['turnstile-min', solveTurnstileMin, {
        url: 'https://turnstile.example',
        siteKey: 'test-site-key',
    }, {
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
    ['turnstile-max', solveTurnstileMax, { url: 'https://turnstile.example' }, {
        addInitScript: jest.fn().mockResolvedValue(),
    }],
    ['waf-session', wafSession, { url: 'https://waf.example' }, {
        evaluate: jest.fn().mockResolvedValue(false).mockResolvedValueOnce('en-US'),
        setRequestInterception: jest.fn().mockResolvedValue(),
    }],
])('%s navigation remains governed by the browser lifecycle timeout', async (
    _label,
    endpoint,
    data,
    pageMethods,
) => {
    jest.useFakeTimers()
    const navigationError = new Error('Puppeteer navigation timeout')
    const page = eventPage(pageMethods)
    page.goto = jest.fn((_url, options) => new Promise((_, reject) => {
        setTimeout(() => reject(navigationError), options.timeout ?? 30)
    }))
    const { browser } = browserWith(page)
    let outcome

    try {
        outcome = settle(endpoint(data, { browser, timeoutMs: 60 }))
        let result
        void outcome.then(value => { result = value })

        await jest.advanceTimersByTimeAsync(30)
        expect(result).toBeUndefined()

        await jest.advanceTimersByTimeAsync(30)
        expect(result).toMatchObject({
            status: 'rejected',
            reason: expect.objectContaining({
                code: 'BROWSER_TIMEOUT',
                statusCode: 504,
                retryable: endpoint === getSource ? false : true,
            }),
        })
    } finally {
        if (outcome) await outcome
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('propagates a matching WAF response cookie failure without waiting for timeout', async () => {
    jest.useFakeTimers()
    const url = 'https://waf.example'
    const cookiesError = new Error('cookies failed')
    const page = eventPage({
        evaluate: jest.fn().mockResolvedValue(false).mockResolvedValueOnce('en-US'),
        setRequestInterception: jest.fn().mockResolvedValue(),
        cookies: jest.fn().mockRejectedValue(cookiesError),
    })
    page.goto = jest.fn().mockImplementation(async () => {
        page.emit('response', {
            status: () => 200,
            url: () => url,
        })
    })
    const { browser, context } = browserWith(page)

    try {
        const outcome = settle(wafSession(
            { url },
            { browser, timeoutMs: 25 },
        ))
        let result
        void outcome.then(value => { result = value })

        await jest.advanceTimersByTimeAsync(0)

        expect(result.status).toBe('rejected')
        expect(result.reason).toBe(cookiesError)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})
