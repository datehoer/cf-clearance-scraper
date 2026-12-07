const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const request = require('supertest')
const validate = require('../src/module/reqValidate')
const { createCfsolveSource } = require('../src/endpoints/cfsolveSource')
const { createJobExecutor } = require('../src/module/jobExecutor')
const { createBoundedJobRunner } = require('../src/module/boundedJobRunner')
const { createApp } = require('../src/app')
const { createMetrics } = require('../src/module/metrics')

const url = 'https://careers.cognizant.com/global-en/jobs'
const data = { url, mode: 'source', engine: 'cfsolve' }

function fixture() {
    const child = new EventEmitter()
    for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough()
    child.kill = jest.fn()
    const spawn = jest.fn(() => child)
    const endpoint = createCfsolveSource({ spawn, binaryPath: '/runner/cfsolve-source', profilePath: '/runner/profile.json' })
    const reply = (status = 200, source = '<h1>Jobs</h1>', finalUrl = url) => {
        child.stdout.end(JSON.stringify({ ok: true, result: { source, status, code: status, finalUrl } }))
        child.emit('close', 0)
    }
    return { child, spawn, endpoint, reply }
}

test('accepts only the opt-in source combination', () => {
    expect(validate(data)).toBe(true)
    expect(validate({ ...data, proxy: { host: 'proxy.test', port: 8080 } })).toBe(true)
    for (const input of [
        { ...data, mode: 'waf-session' }, { ...data, mode: 'turnstile-max' },
        { ...data, url: 'http://careers.cognizant.com/' },
        { ...data, url: 'https://careers.cognizant.com@evil.test/' },
        { ...data, url: 'https://user@www.ymca.org/' },
        { ...data, proxy: { host: 'proxy.test' } },
        { ...data, proxy: { host: 'proxy.test', port: 0 } },
        { mode: 'source', engine: 'vm', url },
    ]) expect(validate(input)).not.toBe(true)
})

test.each([
    'https://careers.progressive.com/search/jobs.json?page=1&per_page=100',
    'https://www.ymca.org/get-involved/careers/opportunities/open-positions',
    'https://careers.hcahealthcare.com/jobs/123',
    'https://jobs.parexel.com/en/job/example/877/123',
    'https://other-employer.example:8443/jobs/123',
    'HTTPS://careers.hcahealthcare.com/jobs/123',
])('supports the opted-in source host %s without a browser', async target => {
    const input = { ...data, url: target }
    expect(validate(input)).toBe(true)
    const f = fixture()
    const result = f.endpoint(input)
    f.reply(200, '<h1>Jobs</h1>', target)
    await expect(result).resolves.toMatchObject({ finalUrl: target, code: 200 })
})

test('returns redirect identity for the caller to assess', async () => {
    const f = fixture()
    const result = f.endpoint(data)
    f.reply(200, '<h1>Wrong employer</h1>', 'https://careers.progressive.com/search/jobs.json')
    await expect(result).resolves.toMatchObject({ finalUrl: 'https://careers.progressive.com/search/jobs.json' })
})

test.each([200, 404, 410])('preserves target HTTP %s through the executor without a browser', async status => {
    const f = fixture()
    const getBrowser = jest.fn(() => { throw new Error('browser must not be used') })
    const executor = createJobExecutor({ browserManager: { getBrowser }, browserTimeoutMs: 60000,
        endpoints: { cfsolveSource: f.endpoint } })
    const result = executor.execute(data, { timeoutMs: 500 })
    f.reply(status)
    await expect(result).resolves.toEqual({ source: '<h1>Jobs</h1>', status, code: status,
        finalUrl: url, engine_used: 'cfsolve' })
    expect(getBrowser).not.toHaveBeenCalled()
})

test('passes proxy credentials only through stdin and uses the bundled profile', async () => {
    const f = fixture()
    const input = []
    f.child.stdin.on('data', chunk => input.push(chunk))
    const proxy = { host: 'proxy.test', port: 8080, username: 'user', password: 'private' }
    const result = f.endpoint({ ...data, proxy }, { timeoutMs: 900 })
    f.reply()
    await result
    expect(f.spawn).toHaveBeenCalledWith('/runner/cfsolve-source', [], {
        cwd: '/runner', env: { LANG: 'C.UTF-8', CFSOLVE_PROFILE: '/runner/profile.json' },
        stdio: ['pipe', 'pipe', 'pipe'],
    })
    const payload = JSON.parse(Buffer.concat(input).toString())
    expect(payload).toMatchObject({ url, proxy })
    expect(payload.timeout_ms).toBeGreaterThan(0)
    expect(payload.timeout_ms).toBeLessThanOrEqual(900)
})

test('honors executable and profile overrides loaded after module initialization', async () => {
    const f = fixture()
    const before = { bin: process.env.CFSOLVE_BIN, profile: process.env.CFSOLVE_PROFILE }
    delete process.env.CFSOLVE_BIN
    delete process.env.CFSOLVE_PROFILE
    const endpoint = createCfsolveSource({ spawn: f.spawn })
    try {
        // index.js loads .env after importing the default endpoints.
        process.env.CFSOLVE_BIN = '/late-env/cfsolve-source'
        process.env.CFSOLVE_PROFILE = '/late-env/profile.json'
        const result = endpoint(data)
        f.reply()
        await result
        expect(f.spawn.mock.calls[0][0]).toBe('/late-env/cfsolve-source')
        expect(f.spawn.mock.calls[0][2].env.CFSOLVE_PROFILE).toBe('/late-env/profile.json')
    } finally {
        if (before.bin === undefined) delete process.env.CFSOLVE_BIN
        else process.env.CFSOLVE_BIN = before.bin
        if (before.profile === undefined) delete process.env.CFSOLVE_PROFILE
        else process.env.CFSOLVE_PROFILE = before.profile
    }
})

test.each([
    [200, '<script>window._cf_chl_opt = {}</script>', url, 'CFSOLVE_CHALLENGE_REMAINED'],
    [403, '<title>Attention Required! | Cloudflare</title><div id="cf-error-details">Denied</div>', url, 'CFSOLVE_CHALLENGE_REMAINED'],
    [200, '<TITLE class="error"> Attention Required!\n|Cloudflare</TITLE><form id="challenge-form"></form>', url, 'CFSOLVE_CHALLENGE_REMAINED'],
    [503, '<title>Just a moment...</title><div class="cf-chl-widget"></div>', url, 'CFSOLVE_CHALLENGE_REMAINED'],
    [200, 'invalid scheme', 'http://example.test/', 'CFSOLVE_REDIRECT'],
    [200, 'credentials', 'https://user:password@example.test/', 'CFSOLVE_REDIRECT'],
    [999, 'invalid status', url, 'CFSOLVE_INVALID_RESULT'],
])('classifies invalid native success responses', async (status, html, finalUrl, code) => {
    const f = fixture()
    const result = f.endpoint(data)
    f.reply(status, html, finalUrl)
    await expect(result).rejects.toMatchObject({ code, statusCode: 500 })
})

test.each([404, 410])('preserves genuine target error %s with ordinary Cloudflare text', async status => {
    const f = fixture()
    const html = '<title>Job not found</title><div id="cf-error-details">Attention Required! | Cloudflare experience</div><div class="cf-turnstile">Application form</div>'
    const result = f.endpoint(data)
    f.reply(status, html)
    await expect(result).resolves.toMatchObject({ source: html, status, code: status })
})

test('aborting kills the native process and retains its slot until process close', async () => {
    const f = fixture()
    const replacement = fixture()
    f.spawn.mockReturnValueOnce(f.child).mockReturnValueOnce(replacement.child)
    const controller = new AbortController()
    const runner = createBoundedJobRunner({ execute: f.endpoint, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 1000 })
    const first = runner.submit(data, { signal: controller.signal })
    await Promise.resolve()
    const queued = runner.submit(data)
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
    expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(f.spawn).toHaveBeenCalledTimes(1)
    f.child.emit('close', null)
    await new Promise(resolve => setImmediate(resolve))
    expect(f.spawn).toHaveBeenCalledTimes(2)
    replacement.reply()
    await queued
})

test('native failure output and stderr cannot leak into public errors', async () => {
    const f = fixture()
    const result = f.endpoint(data)
    f.child.stdout.end(JSON.stringify({ ok: false, errorCode: 'secret=https://user:private@proxy.test' }))
    f.child.stderr.end('password=private')
    f.child.emit('close', 1)
    await expect(result).rejects.toMatchObject({ message: 'The cfsolve solver failed', code: 'CFSOLVE_FAILED' })
})

test('a native timeout is a classified timeout rather than a solver failure', async () => {
    const f = fixture()
    const result = f.endpoint(data)
    f.child.stdout.end(JSON.stringify({ ok: false, errorCode: 'CFSOLVE_TIMEOUT' }))
    f.child.emit('close', 1)
    await expect(result).rejects.toMatchObject({ code: 'CFSOLVE_TIMEOUT', statusCode: 504, retryable: true })
})

test('preserves a solver rejection and its safe phase instead of collapsing it', async () => {
    const f = fixture()
    const result = f.endpoint(data)
    f.child.stdout.end(JSON.stringify({ ok: false, errorCode: 'CFSOLVE_REJECTED',
        errorDetails: { kind: 'rejected', stage: 'probes' } }))
    f.child.emit('close', 1)
    await expect(result).rejects.toMatchObject({ code: 'CFSOLVE_REJECTED', statusCode: 500,
        errorDetails: { kind: 'rejected', stage: 'probes' } })
})

test.each([
    ['CFSOLVE_BLOCKED', { stage: 'solve', upstreamStatus: 403 }, 'blocked'],
    ['CFSOLVE_UNSUPPORTED', { stage: 'solve' }, 'unsupported'],
    ['CFSOLVE_SINK', { stage: 'clearance' }, 'sink'],
])('preserves %s while dropping private or malformed native diagnostic fields', async (code, details, kind) => {
    const f = fixture()
    const result = f.endpoint(data)
    f.child.stdout.end(JSON.stringify({ ok: false, errorCode: code,
        errorDetails: { ...details, kind: 'private-password', message: 'token=private',
            proxy: 'https://user:private@proxy.test/', source: '<html>private</html>' } }))
    f.child.emit('close', 1)
    try { await result; throw new Error('expected classified failure') } catch (error) {
        expect(error.code).toBe(code)
        expect(error.errorDetails).toEqual({ kind, ...details, exitCode: 1 })
        expect(JSON.stringify(error)).not.toContain('private')
    }
})

test('malformed native error codes and process signals still produce bounded diagnostics', async () => {
    const f = fixture()
    const result = f.endpoint(data)
    f.child.stdout.end(JSON.stringify({ ok: false, errorCode: { toString: 'private' },
        errorDetails: { stage: 'private-password', upstreamStatus: '403' } }))
    f.child.emit('close', null, 'SIGSEGV')
    await expect(result).rejects.toMatchObject({ code: 'CFSOLVE_PROCESS_FAILED',
        errorDetails: { kind: 'process', signal: 'SIGSEGV' } })
})

test('the outer deadline kills execution and is counted as a timeout', async () => {
    jest.useFakeTimers()
    const f = fixture()
    const metrics = { observeCfsolveExecution: jest.fn() }
    const runner = createBoundedJobRunner({ execute: (input, lifecycle) => f.endpoint(input, { ...lifecycle, metrics }),
        concurrency: 1, maxWaiting: 1, requestTimeoutMs: 1000 })
    const result = runner.submit(data, { requestTimeoutMs: 20 })
    const assertion = expect(result).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    await jest.advanceTimersByTimeAsync(20)
    await assertion
    expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
    f.child.emit('close', null)
    await Promise.resolve()
    expect(metrics.observeCfsolveExecution).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
    jest.useRealTimers()
})

test('HTTP authentication, target status and native metrics use the real application path', async () => {
    const f = fixture()
    const metrics = createMetrics()
    const executor = createJobExecutor({ browserManager: { getBrowser: () => { throw new Error('unused') } },
        metrics, endpoints: { cfsolveSource: f.endpoint } })
    const producer = createBoundedJobRunner({ execute: (input, lifecycle) => executor.execute(input, lifecycle),
        concurrency: 1, maxWaiting: 1, requestTimeoutMs: 1000 })
    const app = createApp({ config: { clientKey: 'fixture-key' }, producer,
        health: {}, metrics, logger: { info() {}, error() {} }, requestTracker: { begin: () => () => {} } })
    await request(app).post('/cf-clearance-scraper').send(data).expect(401)
    const response = request(app).post('/cf-clearance-scraper').set('x-client-key', 'fixture-key')
        .set('X-Request-Timeout-Ms', '500').send(data).then(value => value)
    for (let n = 0; !f.spawn.mock.calls.length && n < 100; n++) await new Promise(resolve => setImmediate(resolve))
    f.reply(410)
    const actual = await response
    expect(actual.status).toBe(410)
    expect(actual.body).toMatchObject({ code: 410, status: 410, engine_used: 'cfsolve' })
    expect(await metrics.render()).toContain('cfsolve_requests_total{outcome="success",status_class="4xx"} 1')
})
