jest.mock('../src/module/browserConnection', () => ({ createBrowserPage: context => context.newPage() }))
const { EventEmitter } = require('events')
const getSource = require('../src/endpoints/getSource')
const validate = require('../src/module/reqValidate')

function fixture() {
    const frame = {}
    const page = Object.assign(new EventEmitter(), {
        mainFrame: () => frame,
        url: jest.fn(() => 'https://example.test/job'),
        content: jest.fn().mockResolvedValue('<html>Job</html>'),
        evaluate: jest.fn().mockResolvedValue({ source: '<html>Job</html>', ready: true }),
        close: jest.fn().mockResolvedValue(),
        authenticate: jest.fn().mockResolvedValue(),
    })
    function response(status = 200, url = 'https://example.test/job', headers = {}, main = true) {
        return {
            status: () => status, url: () => url, headers: () => headers,
            request: () => ({ isNavigationRequest: () => main, frame: () => frame }),
        }
    }
    function navigate(res) {
        page.url.mockReturnValue(res.url())
        page.emit('response', res)
        page.emit('domcontentloaded')
        return res
    }
    page.goto = jest.fn(async () => navigate(response()))
    const context = { newPage: async () => page, close: jest.fn().mockResolvedValue() }
    const browser = { newContext: jest.fn().mockResolvedValue(context) }
    const onDiagnostics = jest.fn()
    const run = (options = {}, data = {}) => getSource({ url: 'https://example.test/job', ...data }, {
        browser, timeoutMs: 1200, cleanupTimeoutMs: 10, onDiagnostics, ...options,
    })
    return { page, response, navigate, run, context, browser, onDiagnostics }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

async function finish(promise, ms = 300) {
    const outcome = promise.then(value => ({ value }), error => ({ error }))
    await jest.advanceTimersByTimeAsync(ms)
    return outcome
}

test.each([200, 202, 300, 302, 403, 404, 410, 500])('returns actual main document status %s without timing out', async status => {
    const f = fixture()
    f.page.goto.mockImplementation(async () => f.navigate(f.response(status)))
    const { value } = await finish(f.run())
    expect(value).toEqual({ source: '<html>Job</html>', code: status, status, finalUrl: 'https://example.test/job' })
    expect(f.page.close).toHaveBeenCalledTimes(1)
    expect(f.context.close).toHaveBeenCalledTimes(1)
    expect(f.page.listenerCount('response')).toBe(0)
    expect(f.page.listenerCount('domcontentloaded')).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
})

test.each([301, 302, 307, 308])('follows %s redirects and ignores subresource responses', async status => {
    const f = fixture()
    f.page.goto.mockImplementation(async () => {
        f.page.emit('response', f.response(status))
        f.page.emit('response', f.response(200, 'https://example.test/job', {}, false))
        return f.navigate(f.response(410, 'https://other.test/gone'))
    })
    const { value } = await finish(f.run())
    expect(value).toMatchObject({ code: 410, status: 410, finalUrl: 'https://other.test/gone' })
})

test('waits for DOM readiness and preserves proxy authentication', async () => {
    const f = fixture()
    const res = f.response()
    let ready
    f.page.goto.mockImplementation(() => {
        f.page.emit('response', res)
        return new Promise(resolve => { ready = () => resolve(f.navigate(res)) })
    })
    const proxy = { host: 'proxy.test', port: 80, username: 'user', password: 'pass' }
    const pending = f.run({}, { proxy })
    await jest.advanceTimersByTimeAsync(501)
    expect(f.page.content).not.toHaveBeenCalled()
    ready()
    expect((await finish(pending)).value.code).toBe(200)
    expect(f.browser.newContext).toHaveBeenCalledWith({ proxy: { server: 'http://proxy.test:80', username: 'user', password: 'pass' } })
})

test('does not turn a received 200 with failed navigation into success', async () => {
    const f = fixture()
    f.page.goto.mockImplementation(async () => {
        f.page.emit('response', f.response())
        throw new Error('net::ERR_CONNECTION_RESET secret-url')
    })
    const { error } = await finish(f.run())
    expect(error).toMatchObject({ code: 'SOURCE_NAVIGATION_FAILED', retryable: false })
    expect(f.page.content).not.toHaveBeenCalled()
    expect(f.onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ navigationError: 'net::ERR_CONNECTION_RESET' }))
})

test('propagates content errors and still cleans up', async () => {
    const f = fixture()
    const failure = new Error('content failed')
    f.page.content.mockRejectedValue(failure)
    expect((await finish(f.run())).error).toBe(failure)
    expect(f.page.close).toHaveBeenCalledTimes(1)
    expect(f.context.close).toHaveBeenCalledTimes(1)
})

test.each([
    [403, '<html>checking</html>', { 'cf-mitigated': 'challenge' }],
    [202, '<html>checking</html>', { 'x-amzn-waf-action': 'challenge' }],
    [200, '<html><script>window._cf_chl_opt = {};</script></html>', {}],
    [200, '<title>Just a moment...</title><form id="challenge-form"></form>', {}],
])('fails unresolved challenge with status %s instead of returning it as source', async (status, html, headers) => {
    const f = fixture()
    f.page.content.mockResolvedValue(html)
    f.page.goto.mockImplementation(async () => f.navigate(f.response(status, 'https://example.test/job', headers)))
    const { error } = await finish(f.run(), 1250)
    expect(error).toMatchObject({ code: 'SOURCE_CHALLENGE_TIMEOUT', statusCode: 504, retryable: false })
    expect(f.onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status, challengeSeen: true }))
    expect(f.page.listenerCount('response')).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
})

test('waits through challenge navigation to a real document', async () => {
    const f = fixture()
    f.page.content.mockResolvedValue('<script>window._cf_chl_opt = {};</script>')
    const pending = f.run()
    await jest.advanceTimersByTimeAsync(300)
    f.page.content.mockResolvedValue('<html>Cleared</html>')
    f.navigate(f.response(200, 'https://example.test/cleared'))
    expect((await finish(pending)).value).toMatchObject({ source: '<html>Cleared</html>', finalUrl: 'https://example.test/cleared' })
    expect(f.onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ challenge: 'none', challengeSeen: true }))
})

test('waits for an AWS challenge document to reload the same URL', async () => {
    const f = fixture()
    const url = 'https://example.test/job'
    f.page.content.mockResolvedValue('<html>Checking</html>')
    f.page.goto.mockImplementation(async () => f.navigate(f.response(202, url, { 'x-amzn-waf-action': 'challenge' })))
    const pending = f.run()
    await jest.advanceTimersByTimeAsync(300)
    f.page.content.mockResolvedValue('<html>Job</html>')
    f.navigate(f.response(200, url))
    expect((await finish(pending)).value).toEqual({ source: '<html>Job</html>', code: 200, status: 200, finalUrl: url })
    expect(f.onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ challenge: 'none', challengeSeen: true }))
})

test('waits for the requested class on a successful document captured before rendering', async () => {
    const f = fixture()
    const evaluate = f.page.evaluate
    evaluate.mockResolvedValue({ source: '<html>Shell</html>', ready: false })
    const pending = f.run({}, { readyClass: 'details--data' })
    await jest.advanceTimersByTimeAsync(300)
    evaluate.mockResolvedValue({ source: '<html>Ready</html>', ready: true })
    expect((await finish(pending)).value.source).toBe('<html>Ready</html>')
    expect(evaluate).toHaveBeenCalledWith(expect.any(Function), 'details--data')
})

test('returns closed document responses even with a requested readiness class', async () => {
    const f = fixture()
    f.page.goto.mockImplementation(async () => f.navigate(f.response(410)))
    expect((await finish(f.run({}, { readyClass: 'details--data' }))).value.code).toBe(410)
    expect(f.page.evaluate).not.toHaveBeenCalled()
})

test('admits one readiness class only for browser source requests', () => {
    const request = { url: 'https://example.test/job', mode: 'source', readyClass: 'details--data' }
    expect(validate(request)).toBe(true)
    expect(validate({ ...request, readyClass: '.details--data, body' })).not.toBe(true)
    expect(validate({ ...request, engine: 'cfsolve' })).not.toBe(true)
    expect(validate({ ...request, mode: 'waf-session' })).not.toBe(true)
})

test('a Turnstile form or passive Cloudflare script is not a challenge page', async () => {
    const f = fixture()
    f.page.content.mockResolvedValue('<form class="cf-turnstile"></form><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>')
    expect((await finish(f.run())).value.code).toBe(200)
})

test.each(['timeout', 'abort'])('%s stops polling and closes page/context even with navigation pending', async reason => {
    const f = fixture()
    f.page.goto.mockReturnValue(new Promise(() => {}))
    const controller = new AbortController()
    const pending = f.run({ signal: controller.signal })
    await jest.advanceTimersByTimeAsync(5)
    if (reason === 'abort') controller.abort()
    const { error } = await finish(pending, 1250)
    expect(error).toMatchObject({ code: reason === 'abort' ? 'REQUEST_ABORTED' : 'BROWSER_TIMEOUT', retryable: false })
    expect(f.page.close).toHaveBeenCalledTimes(1)
    expect(f.context.close).toHaveBeenCalledTimes(1)
    expect(f.page.listenerCount('response')).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
})

test('allows a History API URL change without another document response', async () => {
    const f = fixture()
    f.page.goto.mockImplementation(async () => {
        const response = f.navigate(f.response())
        f.page.url.mockReturnValue('https://example.test/canonical')
        return response
    })
    expect((await finish(f.run())).value).toMatchObject({ code: 200, finalUrl: 'https://example.test/canonical' })
    expect(f.onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ finalUrl: 'https://example.test/canonical' }))
})
