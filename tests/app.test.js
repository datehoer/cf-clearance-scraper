const http = require('node:http')
const { EventEmitter } = require('node:events')

const request = require('supertest')

const { createApp } = require('../src/app')
const { main } = require('../src/index')
const { installLifecycle: installDefaultLifecycle } = require('../src/module/lifecycle')

function createFixture(overrides = {}) {
    const finishHttpRequest = jest.fn()
    const producer = overrides.producer || {
        submit: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }),
    }
    const health = overrides.health || {
        isLive: () => true,
        isStarted: () => true,
        isReady: () => true,
        snapshot: () => ({ live: true, started: true, ready: true }),
    }
    const metrics = overrides.metrics || {
        contentType: 'text/plain; version=0.0.4; charset=utf-8',
        render: jest.fn().mockResolvedValue('metric 1\n'),
        startHttpRequest: jest.fn(() => finishHttpRequest),
    }
    const logger = overrides.logger || {
        info: jest.fn(),
        error: jest.fn(),
    }
    const requestTracker = overrides.requestTracker || {
        begin: jest.fn(() => jest.fn()),
    }
    const uuid = overrides.uuid || jest.fn(() => 'request-123')
    const config = {
        clientKey: null,
        authToken: null,
        ...overrides.config,
    }
    const app = createApp({
        config,
        producer,
        health,
        metrics,
        logger,
        requestTracker,
        uuid,
    })

    return {
        app,
        config,
        producer,
        health,
        metrics,
        logger,
        requestTracker,
        uuid,
        finishHttpRequest,
    }
}

function publicError({ statusCode, message, code, retryable = false }) {
    return Object.assign(new Error(message), { statusCode, code, retryable })
}

test('passes the caller timeout header to the queue deadline option', async () => {
    const f = createFixture()
    await request(f.app).post('/cf-clearance-scraper')
        .set('X-Request-Timeout-Ms', '5000')
        .send({mode:'turnstile-min',url:'https://example.test'}).expect(200)
    expect(f.producer.submit).toHaveBeenCalledWith(expect.any(Object),
        expect.objectContaining({requestTimeoutMs:5000}))
})

test.each(['0','-1','1.5','NaN','Infinity','9007199254740992','12, 13'])('rejects invalid caller timeout %s before enqueue', async value => {
    const f = createFixture()
    await request(f.app).post('/cf-clearance-scraper').set('X-Request-Timeout-Ms',value)
        .send({mode:'turnstile-min',url:'https://example.test'}).expect(400)
    expect(f.producer.submit).not.toHaveBeenCalled()
})

async function waitUntil(predicate, attempts = 100) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (predicate()) return
        await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error('Condition was not met')
}

function observePromise(promise) {
    const observed = {
        settled: false,
        status: null,
        value: undefined,
        error: undefined,
    }
    void promise.then(
        value => {
            observed.settled = true
            observed.status = 'fulfilled'
            observed.value = value
        },
        error => {
            observed.settled = true
            observed.status = 'rejected'
            observed.error = error
        },
    )
    return observed
}

function listen(app) {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server))
        server.once('error', reject)
    })
}

function close(server) {
    return new Promise((resolve, reject) => {
        server.close(error => {
            if (error) reject(error)
            else resolve()
        })
    })
}

test('passes a generated requestId and AbortSignal only to producer.submit', async () => {
    const fixture = createFixture()
    const body = {
        url: 'https://example.com/path?secret=hidden',
        mode: 'source',
        proxy: { host: 'proxy.local', port: 8080, password: 'proxy-password' },
    }

    const response = await request(fixture.app)
        .post('/cf-clearance-scraper')
        .set('X-Request-ID', 'client-controlled-id')
        .send(body)
        .expect(200, { source: '<html>', code: 200 })

    expect(response.headers['x-request-id']).toBe('request-123')
    expect(fixture.uuid).toHaveBeenCalledTimes(1)
    expect(fixture.producer.submit).toHaveBeenCalledTimes(1)
    expect(fixture.producer.submit).toHaveBeenCalledWith(body, {
        signal: expect.any(AbortSignal),
        requestId: 'request-123',
    })
})

test('keeps the generated request id header when producer execution fails', async () => {
    const fixture = createFixture({
        producer: {
            submit: jest.fn().mockRejectedValue(publicError({
                statusCode: 503,
                code: 'REDIS_UNAVAILABLE',
                message: 'The distributed queue is temporarily unavailable',
                retryable: true,
            })),
        },
    })

    const response = await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(503)

    expect(response.headers['x-request-id']).toBe('request-123')
})

test('passes through a successful result using its response code', async () => {
    const result = { token: 'turnstile-token', code: 201 }
    const fixture = createFixture({
        producer: { submit: jest.fn().mockResolvedValue(result) },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'turnstile-min' })
        .expect(201, result)
})

test.each([undefined, null, '200', 99, 600, 200.5, Number.NaN])(
    'uses a safe 500 status when result.code is %p',
    async code => {
        const result = { source: '<html>', code }
        const fixture = createFixture({
            producer: { submit: jest.fn().mockResolvedValue(result) },
        })

        const response = await request(fixture.app)
            .post('/cf-clearance-scraper')
            .send({ url: 'https://example.com', mode: 'source' })
            .expect(500)

        expect(response.body).toEqual(JSON.parse(JSON.stringify(result)))
    },
)

test.each([
    [429, 'QUEUE_FULL', 'The request queue is full', true],
    [503, 'REDIS_UNAVAILABLE', 'The distributed queue is temporarily unavailable', true],
    [504, 'REQUEST_TIMEOUT', 'The request deadline was exceeded', true],
    [500, undefined, 'The request could not be completed', false],
])('maps producer status %i to the public response contract', async (
    statusCode,
    code,
    message,
    retryable,
) => {
    const error = publicError({ statusCode, code, message, retryable })
    const fixture = createFixture({
        producer: { submit: jest.fn().mockRejectedValue(error) },
    })

    const response = await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(statusCode, { code: statusCode, message, ...(code ? { errorCode: code } : {}), retryable })

    if (statusCode === 429 && retryable) {
        expect(response.headers['retry-after']).toBe('1')
    } else {
        expect(response.headers['retry-after']).toBeUndefined()
    }
})

test('returns and logs the specific VM failure through the HTTP endpoint', async () => {
    const { PassThrough } = require('node:stream')
    const { createAwsWafVmSession } = require('../src/endpoints/awsWafVmSession')
    const { createLogger } = require('../src/module/logger')
    const reason = 'AWS WAF signal identifier was not found'
    const entries = []
    const endpoint = createAwsWafVmSession({ spawn: () => {
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = jest.fn()
        setImmediate(() => {
            child.stdout.end(JSON.stringify({ ok: false, error: reason }))
            child.emit('close', 1)
        })
        return child
    } })
    const fixture = createFixture({
        producer: { submit: data => endpoint(data, { timeoutMs: 1000 }) },
        logger: createLogger({ writer: line => entries.push(JSON.parse(line)) }),
    })
    await request(fixture.app).post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'waf-session', engine: 'vm' })
        .expect(500, { code: 500, errorCode: 'AWS_WAF_VM_FAILED', message: reason, retryable: true })
    expect(entries).toContainEqual(expect.objectContaining({
        event: 'http_request_failed', message: reason, errorCode: 'AWS_WAF_VM_FAILED',
    }))
})

test('does not set Retry-After for a non-retryable 429', async () => {
    const fixture = createFixture({
        producer: {
            submit: jest.fn().mockRejectedValue(publicError({
                statusCode: 429,
                code: 'QUEUE_REJECTED',
                message: 'The request cannot be retried',
                retryable: false,
            })),
        },
    })

    const response = await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(429)

    expect(response.headers['retry-after']).toBeUndefined()
})

test('maps an unknown producer error to a safe 500 without logging secrets', async () => {
    const sensitiveError = new Error(
        'failed https://example.com/path?token=secret-token proxy-password',
    )
    sensitiveError.code = 'secret-error-code'
    const fixture = createFixture({
        producer: { submit: jest.fn().mockRejectedValue(sensitiveError) },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({
            url: 'https://example.com/path?token=secret-token',
            mode: 'source',
            proxy: { host: 'proxy.local', port: 8080, password: 'proxy-password' },
        })
        .expect(500, { code: 500, message: 'Internal Server Error' })

    expect(fixture.logger.error).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(fixture.logger.error.mock.calls)
    expect(logged).not.toContain('https://example.com')
    expect(logged).not.toContain('secret-token')
    expect(logged).not.toContain('proxy-password')
    expect(logged).not.toContain('secret-error-code')
})

test('returns the existing JSON 404 response for unknown routes', async () => {
    const fixture = createFixture()

    await request(fixture.app)
        .get('/unknown')
        .expect(404, { code: 404, message: 'Not Found' })

    expect(fixture.producer.submit).not.toHaveBeenCalled()
})

test('records the final HTTP status when the optional metrics hook exists', async () => {
    const fixture = createFixture()

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(200)

    expect(fixture.metrics.startHttpRequest).toHaveBeenCalledWith({
        method: 'POST',
        route: '/cf-clearance-scraper',
    })
    expect(fixture.finishHttpRequest).toHaveBeenCalledTimes(1)
    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode: 200,
        mode: 'source',
        outcome: 'success',
    })
    expect(fixture.logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'http_request_completed',
        requestId: 'request-123',
        jobId: 'request-123',
        mode: 'source',
        totalMs: expect.any(Number),
        outcome: 'success',
    }))
})

test.each([404, 410])('separates target HTTP %i from service failures', async statusCode => {
    const result = { code: statusCode, source: '<html>Position unavailable</html>' }
    const fixture = createFixture({
        producer: { submit: jest.fn().mockResolvedValue(result) },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com/closed-job', mode: 'source' })
        .expect(statusCode, result)

    expect(fixture.finishHttpRequest).toHaveBeenCalledTimes(1)
    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode,
        mode: 'source',
        outcome: 'not_found',
    })
    expect(fixture.logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'http_request_completed',
        statusCode,
        outcome: 'not_found',
    }))
    expect(fixture.logger.error).not.toHaveBeenCalled()
})

test('records and logs a classified HTTP failure without sensitive request data', async () => {
    const fixture = createFixture({
        producer: {
            submit: jest.fn().mockRejectedValue(publicError({
                statusCode: 504,
                code: 'REQUEST_TIMEOUT',
                message: 'The request deadline was exceeded',
                retryable: true,
            })),
        },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({
            url: 'https://example.test/private?token=secret',
            mode: 'source',
            proxy: { password: 'proxy-secret' },
        })
        .expect(504)

    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode: 504,
        mode: 'source',
        outcome: 'timeout',
    })
    expect(fixture.logger.error).toHaveBeenCalledWith(expect.objectContaining({
        event: 'http_request_failed',
        requestId: 'request-123',
        jobId: 'request-123',
        errorCode: 'REQUEST_TIMEOUT',
        outcome: 'timeout',
    }))
    expect(JSON.stringify(fixture.logger.error.mock.calls)).not.toContain('example.test')
    expect(JSON.stringify(fixture.logger.error.mock.calls)).not.toContain('proxy-secret')
})

test('starts trackers before parsing and counts malformed JSON as bad_request', async () => {
    const complete = jest.fn()
    const fixture = createFixture({
        requestTracker: { begin: jest.fn(() => complete) },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .set('content-type', 'application/json')
        .send('{"mode":')
        .expect(400, { code: 400, message: 'Bad Request' })

    expect(fixture.requestTracker.begin).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(fixture.metrics.startHttpRequest).toHaveBeenCalledTimes(1)
    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode: 400,
        mode: undefined,
        outcome: 'bad_request',
    })
    expect(fixture.producer.submit).not.toHaveBeenCalled()
})

test('preserves an oversized JSON parser failure as a safe HTTP 413', async () => {
    const complete = jest.fn()
    const fixture = createFixture({
        requestTracker: { begin: jest.fn(() => complete) },
    })
    const oversizedBody = JSON.stringify({
        url: 'https://example.com',
        mode: 'source',
        padding: 'x'.repeat(100 * 1024),
    })
    expect(Buffer.byteLength(oversizedBody)).toBeGreaterThan(100 * 1024)

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .set('content-type', 'application/json')
        .send(oversizedBody)
        .expect(413, { code: 413, message: 'Payload Too Large' })

    expect(fixture.requestTracker.begin).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode: 413,
        mode: undefined,
        outcome: 'bad_request',
    })
    expect(fixture.producer.submit).not.toHaveBeenCalled()
})

test('preserves an unsupported JSON charset as a safe HTTP 415', async () => {
    const complete = jest.fn()
    const fixture = createFixture({
        requestTracker: { begin: jest.fn(() => complete) },
    })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .set('content-type', 'application/json; charset=iso-8859-1')
        .send('{}')
        .expect(415, { code: 415, message: 'Unsupported Media Type' })

    expect(fixture.requestTracker.begin).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
        statusCode: 415,
        mode: undefined,
        outcome: 'bad_request',
    })
    expect(fixture.producer.submit).not.toHaveBeenCalled()
})

test('starts trackers before a slow body and counts an aborted upload once', async () => {
    const complete = jest.fn()
    const fixture = createFixture({
        requestTracker: { begin: jest.fn(() => complete) },
    })
    const server = await listen(fixture.app)
    const clientRequest = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/cf-clearance-scraper',
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'content-length': '1000',
        },
    })
    clientRequest.on('error', () => {})
    clientRequest.write('{"url":"https://example.com"')

    try {
        await waitUntil(() => fixture.metrics.startHttpRequest.mock.calls.length === 1)
        expect(fixture.requestTracker.begin).toHaveBeenCalledTimes(1)
        expect(fixture.producer.submit).not.toHaveBeenCalled()

        clientRequest.destroy()
        await waitUntil(() => fixture.finishHttpRequest.mock.calls.length === 1)
        await waitUntil(() => complete.mock.calls.length === 1)

        expect(fixture.finishHttpRequest).toHaveBeenCalledWith({
            statusCode: 200,
            mode: undefined,
            outcome: 'aborted',
        })
        expect(fixture.producer.submit).not.toHaveBeenCalled()
    } finally {
        clientRequest.destroy()
        await close(server)
    }
})

test('tracks only business POSTs and completes each one idempotently', async () => {
    const complete = jest.fn()
    const requestTracker = { begin: jest.fn(() => complete) }
    const fixture = createFixture({ requestTracker })

    await request(fixture.app).get('/livez').expect(200)
    await request(fixture.app).get('/health').expect(200)
    await request(fixture.app).get('/metrics').expect(200)
    await request(fixture.app).post('/unrelated').send({}).expect(404)
    expect(requestTracker.begin).not.toHaveBeenCalled()
    expect(fixture.metrics.startHttpRequest).not.toHaveBeenCalled()

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(200)

    expect(requestTracker.begin).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(fixture.metrics.startHttpRequest).toHaveBeenCalledTimes(1)
})

test.each([
    '/cf-clearance-scraper/',
    '/CF-CLEARANCE-SCRAPER',
])('tracks the business POST variant Express routes at %s', async path => {
    const complete = jest.fn()
    const requestTracker = { begin: jest.fn(() => complete) }
    const fixture = createFixture({ requestTracker })

    await request(fixture.app)
        .post(path)
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(200)

    expect(fixture.producer.submit).toHaveBeenCalledTimes(1)
    expect(requestTracker.begin).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
})

test('does not abort a completed request when the normal response closes', async () => {
    let submittedSignal
    const producer = {
        submit: jest.fn(async (_data, { signal }) => {
            submittedSignal = signal
            return { source: '<html>', code: 200 }
        }),
    }
    const fixture = createFixture({ producer })

    await request(fixture.app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(200)
    await new Promise(resolve => setImmediate(resolve))

    expect(submittedSignal.aborted).toBe(false)
})

test('propagates client disconnects through AbortSignal and does not write a response', async () => {
    let submittedSignal
    const producer = {
        submit: jest.fn((_data, { signal }) => {
            submittedSignal = signal
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => {
                    reject(publicError({
                        statusCode: 499,
                        code: 'REQUEST_ABORTED',
                        message: 'The request was aborted by the client',
                    }))
                }, { once: true })
            })
        }),
    }
    const fixture = createFixture({ producer })
    const server = await listen(fixture.app)
    const payload = JSON.stringify({ url: 'https://example.com', mode: 'source' })
    const clientRequest = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/cf-clearance-scraper',
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
        },
    })
    clientRequest.on('error', () => {})
    clientRequest.end(payload)

    try {
        await waitUntil(() => submittedSignal !== undefined)
        clientRequest.destroy()
        await waitUntil(() => submittedSignal.aborted)

        expect(producer.submit).toHaveBeenCalledTimes(1)
        expect(fixture.logger.error).not.toHaveBeenCalled()
    } finally {
        await close(server)
    }
})

test('does not complete a response when producer resolves after the client disconnects', async () => {
    let submittedSignal
    let resolveProducer
    const producer = {
        submit: jest.fn((_data, { signal }) => {
            submittedSignal = signal
            return new Promise(resolve => {
                resolveProducer = resolve
            })
        }),
    }
    const fixture = createFixture({ producer })
    const server = await listen(fixture.app)
    const payload = JSON.stringify({ url: 'https://example.com', mode: 'source' })
    const clientRequest = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/cf-clearance-scraper',
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
        },
    })
    clientRequest.on('error', () => {})
    clientRequest.end(payload)

    try {
        await waitUntil(() => submittedSignal !== undefined)
        clientRequest.destroy()
        await waitUntil(() => submittedSignal.aborted)
        resolveProducer({ source: '<html>', code: 200 })
        await new Promise(resolve => setImmediate(resolve))

        expect(fixture.logger.info).not.toHaveBeenCalled()
        expect(fixture.logger.error).not.toHaveBeenCalled()
    } finally {
        await close(server)
    }
})

test('serves asynchronous metrics through the injected facade', async () => {
    const fixture = createFixture()

    const response = await request(fixture.app)
        .get('/metrics')
        .expect(200)

    expect(response.headers['content-type']).toContain('text/plain')
    expect(response.text).toBe('metric 1\n')
    expect(fixture.metrics.render).toHaveBeenCalledTimes(1)
})

test('keeps non-parser handler status fields behind the generic 500 boundary', async () => {
    const internalError = Object.assign(new Error('private metrics failure'), {
        status: 418,
        statusCode: 418,
    })
    const fixture = createFixture({
        metrics: {
            contentType: 'text/plain; version=0.0.4; charset=utf-8',
            render: jest.fn().mockRejectedValue(internalError),
        },
    })

    await request(fixture.app)
        .get('/metrics')
        .expect(500, { code: 500, message: 'Internal Server Error' })

    expect(fixture.logger.error).toHaveBeenCalledWith({
        event: 'http_handler_failed',
        statusCode: 500,
        outcome: 'failure',
        errorCode: 'INTERNAL_ERROR',
    })
    expect(JSON.stringify(fixture.logger.error.mock.calls)).not.toContain('private metrics')
})

test('importing the bootstrap does not construct a runtime, app, or server', () => {
    jest.resetModules()
    const createQueueRuntime = jest.fn()
    const createApplication = jest.fn()
    jest.doMock('../src/queue/runtime', () => ({ createQueueRuntime }))
    jest.doMock('../src/app', () => ({ createApp: createApplication }))

    let imported
    jest.isolateModules(() => {
        imported = require('../src/index')
    })

    expect(imported.main).toEqual(expect.any(Function))
    expect(createQueueRuntime).not.toHaveBeenCalled()
    expect(createApplication).not.toHaveBeenCalled()
    jest.dontMock('../src/queue/runtime')
    jest.dontMock('../src/app')
})

test('bootstrap starts the runtime before creating and listening to the app', async () => {
    const calls = []
    let lifecycleOptions
    const config = {
        port: 4321,
        clientKey: null,
        authToken: null,
        browser: { retryDelayMs: 4321 },
    }
    const producer = { submit: jest.fn() }
    const runtime = {
        producer,
        start: jest.fn(async () => { calls.push('runtime.start') }),
        close: jest.fn(async () => { calls.push('runtime.close') }),
        isReady: jest.fn(() => true),
        snapshot: jest.fn(() => ({ ready: true })),
    }
    const app = { name: 'app' }
    const server = { name: 'server', requestTimeout: 0 }
    const lifecycle = {
        name: 'lifecycle',
        isShuttingDown: jest.fn(() => false),
    }
    const logger = { info: jest.fn(), error: jest.fn() }
    const metrics = { contentType: 'text/plain', render: () => '' }
    const health = {
        snapshot: () => ({ ready: true }),
        setHttpStarted: jest.fn(value => {
            calls.push(`health.httpStarted:${value}`)
        }),
    }
    const requestTracker = { begin: jest.fn(), waitForInflight: jest.fn() }
    const environment = { REDIS_HOST: 'not-read-by-injected-loader' }
    const loadEnvironment = jest.fn(() => { calls.push('environment') })
    const loadConfig = jest.fn(receivedEnvironment => {
        calls.push('config')
        expect(receivedEnvironment).toBe(environment)
        return config
    })
    const createQueueRuntime = jest.fn(options => {
        calls.push('runtime.create')
        expect(options).toEqual({
            config,
            browserRetryDelayMs: 4321,
            logger,
            metrics,
        })
        return runtime
    })
    const createApplication = jest.fn(options => {
        calls.push('app.create')
        expect(options).toEqual({
            config,
            producer,
            health,
            metrics,
            logger,
            requestTracker,
        })
        return app
    })
    const listen = jest.fn(async (receivedApp, port) => {
        calls.push('listen')
        expect(receivedApp).toBe(app)
        expect(port).toBe(4321)
        return server
    })
    const installLifecycle = jest.fn(options => {
        calls.push('lifecycle')
        lifecycleOptions = options
        expect(options).toMatchObject({
            runtime,
            health,
            requestTracker,
            graceMs: 270000,
        })
        expect(options.getServer()).toBeNull()
        return lifecycle
    })

    const handles = await main({
        env: environment,
        process: { on: jest.fn() },
        loadEnvironment,
        loadConfig,
        createQueueRuntime,
        createApp: createApplication,
        listen,
        installLifecycle,
        logger,
        metrics,
        health,
        requestTracker,
    })

    expect(calls).toEqual([
        'environment',
        'config',
        'runtime.create',
        'lifecycle',
        'runtime.start',
        'app.create',
        'listen',
        'health.httpStarted:true',
    ])
    const serverRendezvous = lifecycleOptions.getServer()
    expect(serverRendezvous).toBeInstanceOf(Promise)
    await expect(serverRendezvous).resolves.toBe(server)
    expect(server.requestTimeout).toBe(185000)
    expect(handles).toEqual({
        app,
        config,
        health,
        lifecycle,
        logger,
        metrics,
        requestTracker,
        runtime,
        server,
    })
})

test('SIGTERM after lifecycle installation stops bootstrap before runtime startup', async () => {
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const createApplication = jest.fn(() => ({ name: 'app' }))
    const listenForTest = jest.fn()

    const result = await main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => {
            queueMicrotask(() => processObject.emit('SIGTERM'))
            return runtime
        }),
        createApp: createApplication,
        listen: listenForTest,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    expect(result).toBeNull()
    expect(runtime.start).not.toHaveBeenCalled()
    expect(health.startDraining).toHaveBeenCalledTimes(1)
    expect(runtime.pause).toHaveBeenCalledTimes(1)
    expect(runtime.close).toHaveBeenCalledTimes(1)
    expect(createApplication).not.toHaveBeenCalled()
    expect(listenForTest).not.toHaveBeenCalled()
    expect(health.setHttpStarted).not.toHaveBeenCalledWith(true)
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('a later microtask SIGTERM cannot overtake runtime startup after a false check', async () => {
    const calls = []
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn(() => {
            calls.push('runtime.start')
            return Promise.resolve()
        }),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(() => {
            calls.push('health.startDraining')
        }),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }

    const result = await main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => {
            queueMicrotask(() => {
                queueMicrotask(() => processObject.emit('SIGTERM'))
            })
            return runtime
        }),
        createApp: jest.fn(() => ({ name: 'app' })),
        listen: jest.fn(),
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    expect(result).toBeNull()
    expect(runtime.start).toHaveBeenCalledTimes(1)
    expect(calls.indexOf('runtime.start')).toBeLessThan(
        calls.indexOf('health.startDraining'),
    )
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('SIGTERM during runtime startup stops bootstrap before app creation', async () => {
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    let resolveRuntimeStart
    const runtimeStart = new Promise(resolve => {
        resolveRuntimeStart = resolve
    })
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn(() => runtimeStart),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const createApplication = jest.fn(() => ({ name: 'app' }))
    const listenForTest = jest.fn()

    const startup = main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => runtime),
        createApp: createApplication,
        listen: listenForTest,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    await waitUntil(() => (
        runtime.start.mock.calls.length === 1
        && processObject.listenerCount('SIGTERM') === 1
    ))
    processObject.emit('SIGTERM')
    resolveRuntimeStart()

    await expect(startup).resolves.toBeNull()
    expect(health.startDraining).toHaveBeenCalledTimes(1)
    expect(runtime.pause).toHaveBeenCalledTimes(1)
    expect(runtime.close).toHaveBeenCalledTimes(1)
    expect(createApplication).not.toHaveBeenCalled()
    expect(listenForTest).not.toHaveBeenCalled()
    expect(health.setHttpStarted).not.toHaveBeenCalledWith(true)
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('SIGTERM closes a stalled runtime startup before grace without waiting for listen', async () => {
    jest.useFakeTimers()
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    let resolveRuntimeStart
    const runtimeStart = new Promise(resolve => {
        resolveRuntimeStart = resolve
    })
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn(() => runtimeStart),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(async () => {
            resolveRuntimeStart()
        }),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const createApplication = jest.fn(() => ({ name: 'app' }))
    const listenForTest = jest.fn()

    try {
        const startup = main({
            env: {},
            process: processObject,
            loadEnvironment: jest.fn(),
            loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
            createQueueRuntime: jest.fn(() => runtime),
            createApp: createApplication,
            listen: listenForTest,
            logger: { info: jest.fn(), error: jest.fn() },
            metrics: { contentType: 'text/plain', render: () => '' },
            health,
            requestTracker,
        })
        const observed = observePromise(startup)
        await jest.advanceTimersByTimeAsync(0)
        expect(runtime.start).toHaveBeenCalledTimes(1)

        processObject.emit('SIGTERM')
        await jest.advanceTimersByTimeAsync(0)
        const closeCallsBeforeGrace = runtime.close.mock.calls.length
        await jest.advanceTimersByTimeAsync(270000)
        await jest.advanceTimersByTimeAsync(0)

        expect(closeCallsBeforeGrace).toBe(1)
        expect(runtime.close).toHaveBeenCalledTimes(1)
        expect(observed.settled).toBe(true)
        expect(observed.status).toBe('fulfilled')
        expect(observed.value).toBeNull()
        expect(processObject.exit).not.toHaveBeenCalled()
        expect(createApplication).not.toHaveBeenCalled()
        expect(listenForTest).not.toHaveBeenCalled()
        expect(processObject.listenerCount('SIGTERM')).toBe(0)
        expect(processObject.listenerCount('SIGINT')).toBe(0)
    } finally {
        jest.useRealTimers()
    }
})

test('SIGTERM while listen is pending closes the late server without starting HTTP health', async () => {
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    let resolveListen
    const listenPending = new Promise(resolve => {
        resolveListen = resolve
    })
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const server = {
        requestTimeout: 0,
        close: jest.fn(callback => callback()),
    }
    const listenForTest = jest.fn(() => listenPending)

    const startup = main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => runtime),
        createApp: jest.fn(() => ({ name: 'app' })),
        listen: listenForTest,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    await waitUntil(() => (
        listenForTest.mock.calls.length === 1
        && processObject.listenerCount('SIGTERM') === 1
    ))
    processObject.emit('SIGTERM')
    resolveListen(server)

    await expect(startup).resolves.toBeNull()
    expect(health.startDraining).toHaveBeenCalledTimes(1)
    expect(runtime.pause).toHaveBeenCalledTimes(1)
    expect(runtime.close).toHaveBeenCalledTimes(1)
    expect(server.close).toHaveBeenCalledTimes(1)
    expect(health.setHttpStarted).toHaveBeenCalledWith(false)
    expect(health.setHttpStarted).not.toHaveBeenCalledWith(true)
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('SIGTERM during pending listen bounds a non-settling late server close', async () => {
    jest.useFakeTimers()
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    let resolveListen
    const listenPending = new Promise(resolve => {
        resolveListen = resolve
    })
    const server = {
        requestTimeout: 0,
        close: jest.fn(() => {}),
    }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const listenForTest = jest.fn(() => listenPending)

    try {
        const startup = main({
            env: {},
            process: processObject,
            loadEnvironment: jest.fn(),
            loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
            createQueueRuntime: jest.fn(() => runtime),
            createApp: jest.fn(() => ({ name: 'app' })),
            listen: listenForTest,
            logger: { info: jest.fn(), error: jest.fn() },
            metrics: { contentType: 'text/plain', render: () => '' },
            health,
            requestTracker,
        })
        const observed = observePromise(startup)
        await jest.advanceTimersByTimeAsync(0)
        expect(listenForTest).toHaveBeenCalledTimes(1)

        processObject.emit('SIGTERM')
        resolveListen(server)
        await jest.advanceTimersByTimeAsync(0)
        await jest.advanceTimersByTimeAsync(270000)
        await jest.advanceTimersByTimeAsync(0)

        expect(runtime.close).toHaveBeenCalledTimes(1)
        expect(processObject.exit).toHaveBeenCalledTimes(1)
        expect(processObject.exit).toHaveBeenCalledWith(1)
        expect(observed.settled).toBe(true)
        expect(server.close).toHaveBeenCalledTimes(1)
        expect(processObject.listenerCount('SIGTERM')).toBe(0)
        expect(processObject.listenerCount('SIGINT')).toBe(0)
    } finally {
        jest.useRealTimers()
    }
})

test('a later microtask SIGTERM cannot overtake HTTP startup after a false check', async () => {
    const calls = []
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const server = {
        requestTimeout: 0,
        close: jest.fn(callback => callback()),
    }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(() => {
            calls.push('health.startDraining')
        }),
        setHttpStarted: jest.fn(value => {
            calls.push(`health.httpStarted:${value}`)
        }),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    const listenForTest = jest.fn(() => new Promise(resolve => {
        queueMicrotask(() => {
            queueMicrotask(() => processObject.emit('SIGTERM'))
        })
        resolve(server)
    }))

    const result = await main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => runtime),
        createApp: jest.fn(() => ({ name: 'app' })),
        listen: listenForTest,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    expect(result).not.toBeNull()
    await result.lifecycle.shutdown('test')
    result.lifecycle.dispose()
    expect(calls.indexOf('health.httpStarted:true')).toBeLessThan(
        calls.indexOf('health.startDraining'),
    )
    expect(server.close).toHaveBeenCalledTimes(1)
})

test('startup failure and SIGTERM share ownership of a pending server close', async () => {
    const failure = new Error('startup failed after listen')
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const closeCallbacks = []
    const server = {
        requestTimeout: 0,
        close: jest.fn(callback => {
            closeCallbacks.push(callback)
        }),
    }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(value => {
            if (value === true) throw failure
        }),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }

    const startup = main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => runtime),
        createApp: jest.fn(() => ({ name: 'app' })),
        listen: jest.fn().mockResolvedValue(server),
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    })

    await waitUntil(() => server.close.mock.calls.length === 1)
    processObject.emit('SIGTERM')
    await waitUntil(() => runtime.pause.mock.calls.length === 1)
    await new Promise(resolve => setImmediate(resolve))
    for (const callback of [...closeCallbacks]) callback()

    await expect(startup).rejects.toBe(failure)
    expect(server.close).toHaveBeenCalledTimes(1)
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('startup failure with a non-settling server close remains grace-bounded', async () => {
    jest.useFakeTimers()
    const startupFailure = new Error('HTTP startup failed')
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const server = {
        requestTimeout: 0,
        close: jest.fn(() => {}),
    }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
    }
    const health = {
        startDraining: jest.fn(),
        setHttpStarted: jest.fn(value => {
            if (value === true) throw startupFailure
        }),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }

    try {
        const startup = main({
            env: {},
            process: processObject,
            loadEnvironment: jest.fn(),
            loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
            createQueueRuntime: jest.fn(() => runtime),
            createApp: jest.fn(() => ({ name: 'app' })),
            listen: jest.fn().mockResolvedValue(server),
            logger: { info: jest.fn(), error: jest.fn() },
            metrics: { contentType: 'text/plain', render: () => '' },
            health,
            requestTracker,
        })
        const observed = observePromise(startup)
        await jest.advanceTimersByTimeAsync(0)
        expect(server.close).toHaveBeenCalledTimes(1)

        await jest.advanceTimersByTimeAsync(270000)
        await jest.advanceTimersByTimeAsync(0)

        expect(observed.settled).toBe(true)
        expect(observed.status).toBe('rejected')
        expect(observed.error).toBe(startupFailure)
        expect(runtime.close).toHaveBeenCalledTimes(1)
        expect(server.close).toHaveBeenCalledTimes(1)
        expect(processObject.exit).not.toHaveBeenCalled()
        expect(processObject.listenerCount('SIGTERM')).toBe(0)
        expect(processObject.listenerCount('SIGINT')).toBe(0)
    } finally {
        jest.useRealTimers()
    }
})

test('startup cleanup preserves the original failure and attempts every cleanup step', async () => {
    const startupFailure = new Error('app creation failed')
    const healthCleanupFailure = new Error('health cleanup failed')
    const runtimeCleanupFailure = new Error('runtime cleanup failed')
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    processObject.exit = jest.fn()
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(() => {
            throw runtimeCleanupFailure
        }),
    }
    const health = {
        setHttpStarted: jest.fn(value => {
            if (value === false) throw healthCleanupFailure
        }),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    let lifecycle
    const installLifecycleForTest = jest.fn(options => {
        lifecycle = installDefaultLifecycle(options)
        const dispose = lifecycle.dispose
        lifecycle.dispose = jest.fn(() => dispose())
        return lifecycle
    })

    const observedError = await main({
        env: {},
        process: processObject,
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
        createQueueRuntime: jest.fn(() => runtime),
        createApp: jest.fn(() => {
            throw startupFailure
        }),
        listen: jest.fn(),
        installLifecycle: installLifecycleForTest,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
        health,
        requestTracker,
    }).catch(error => error)

    expect(observedError).toBe(startupFailure)
    expect(health.setHttpStarted).toHaveBeenCalledWith(false)
    expect(runtime.close).toHaveBeenCalledTimes(1)
    expect(lifecycle.dispose).toHaveBeenCalledTimes(1)
    expect(processObject.listenerCount('SIGTERM')).toBe(0)
    expect(processObject.listenerCount('SIGINT')).toBe(0)
})

test('bootstrap creates structured logger and isolated metrics after environment loading', async () => {
    const calls = []
    const logger = { info: jest.fn(), error: jest.fn() }
    const metrics = { contentType: 'text/plain', render: jest.fn(() => '') }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        snapshot: jest.fn(() => ({ ready: true })),
    }
    const health = { setHttpStarted: jest.fn(), snapshot: jest.fn(() => ({})) }
    const requestTracker = { begin: jest.fn(), waitForInflight: jest.fn() }
    const environment = { HOSTNAME: 'pod-from-env' }

    const handles = await main({
        env: environment,
        process: { on: jest.fn() },
        loadEnvironment: jest.fn(() => { calls.push('environment') }),
        loadConfig: jest.fn(() => {
            calls.push('config')
            return { port: 3000, clientKey: null, authToken: null }
        }),
        createLogger: jest.fn(options => {
            calls.push('logger')
            expect(options).toEqual({ pod: 'pod-from-env' })
            return logger
        }),
        createRequestMetrics: jest.fn(() => {
            calls.push('metrics')
            return metrics
        }),
        createQueueRuntime: jest.fn(options => {
            calls.push('runtime')
            expect(options).toEqual(expect.objectContaining({ logger, metrics }))
            return runtime
        }),
        createApp: jest.fn(() => ({ name: 'app' })),
        listen: jest.fn(async () => ({ requestTimeout: 0 })),
        installLifecycle: jest.fn(() => ({ name: 'lifecycle' })),
        health,
        requestTracker,
    })

    expect(calls).toEqual(['environment', 'config', 'logger', 'metrics', 'runtime'])
    expect(handles).toEqual(expect.objectContaining({ logger, metrics }))
})

test('bootstrap creates owned health and request tracker defaults through injectable factories', async () => {
    const config = { port: 3000, clientKey: null, authToken: null }
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        snapshot: jest.fn(() => ({ ready: true })),
    }
    const health = {
        setHttpStarted: jest.fn(),
        snapshot: jest.fn(() => ({ ready: true })),
    }
    const requestTracker = {
        begin: jest.fn(),
        waitForInflight: jest.fn().mockResolvedValue(undefined),
    }
    let healthOptions
    const createHealthState = jest.fn(options => {
        healthOptions = options
        return health
    })
    const createRequestTracker = jest.fn(() => requestTracker)
    const app = { name: 'app' }
    const server = { requestTimeout: 0, close: jest.fn() }
    const lifecycle = { name: 'lifecycle' }
    const createApplication = jest.fn(() => app)
    const installLifecycle = jest.fn(() => lifecycle)

    const handles = await main({
        env: {},
        process: { on: jest.fn(), removeListener: jest.fn() },
        loadEnvironment: jest.fn(),
        loadConfig: jest.fn(() => config),
        createQueueRuntime: jest.fn(() => runtime),
        createHealthState,
        createRequestTracker,
        createApp: createApplication,
        listen: jest.fn(async () => server),
        installLifecycle,
        logger: { info: jest.fn(), error: jest.fn() },
        metrics: { contentType: 'text/plain', render: () => '' },
    })

    expect(createHealthState).toHaveBeenCalledTimes(1)
    expect(createRequestTracker).toHaveBeenCalledTimes(1)
    expect(healthOptions.getRuntimeSnapshot()).toEqual({ ready: true })
    expect(createApplication).toHaveBeenCalledWith(expect.objectContaining({
        health,
        requestTracker,
    }))
    expect(installLifecycle).toHaveBeenCalledWith(expect.objectContaining({
        health,
        requestTracker,
        graceMs: 270000,
    }))
    expect(health.setHttpStarted).toHaveBeenCalledWith(true)
    expect(handles).toEqual(expect.objectContaining({ health, requestTracker }))
})

test.each(['lifecycle', 'runtime.start', 'app.create', 'listen', 'health.httpStarted'])(
    'bootstrap closes a created runtime when %s fails',
    async failingStep => {
        const failure = new Error(`${failingStep} failed`)
        const server = {
            close: jest.fn(callback => callback()),
        }
        const runtime = {
            producer: { submit: jest.fn() },
            start: jest.fn(async () => {
                if (failingStep === 'runtime.start') throw failure
            }),
            close: jest.fn().mockResolvedValue(undefined),
            isReady: jest.fn(() => false),
            snapshot: jest.fn(() => ({ ready: false })),
        }
        const createApplication = jest.fn(() => {
            if (failingStep === 'app.create') throw failure
            return { name: 'app' }
        })
        const listenForTest = jest.fn(async () => {
            if (failingStep === 'listen') throw failure
            return server
        })
        const installLifecycle = jest.fn(() => {
            if (failingStep === 'lifecycle') throw failure
            return lifecycle
        })
        const lifecycle = {
            name: 'lifecycle',
            isShuttingDown: jest.fn(() => false),
            dispose: jest.fn(),
        }
        const health = {
            snapshot: () => ({ ready: false }),
            setHttpStarted: jest.fn(value => {
                if (failingStep === 'health.httpStarted' && value === true) {
                    throw failure
                }
            }),
        }

        await expect(main({
            env: {},
            process: { on: jest.fn(), removeListener: jest.fn() },
            loadEnvironment: jest.fn(),
            loadConfig: jest.fn(() => ({ port: 3000, clientKey: null, authToken: null })),
            createQueueRuntime: jest.fn(() => runtime),
            createApp: createApplication,
            listen: listenForTest,
            installLifecycle,
            logger: { info: jest.fn(), error: jest.fn() },
            metrics: { contentType: 'text/plain', render: () => '' },
            health,
        })).rejects.toBe(failure)

        expect(runtime.close).toHaveBeenCalledTimes(1)
        if (failingStep === 'lifecycle') {
            expect(runtime.start).not.toHaveBeenCalled()
            expect(createApplication).not.toHaveBeenCalled()
            expect(listenForTest).not.toHaveBeenCalled()
            expect(server.close).not.toHaveBeenCalled()
            expect(lifecycle.dispose).not.toHaveBeenCalled()
        } else {
            expect(lifecycle.dispose).toHaveBeenCalledTimes(1)
        }
        if (failingStep === 'health.httpStarted') {
            expect(server.close).toHaveBeenCalledTimes(1)
        }
    },
)

test('bootstrap uses the single-process runtime when the queue is disabled', async () => {
    const runtime = {
        producer: { submit: jest.fn() },
        start: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
        isReady: jest.fn(() => true),
        snapshot: jest.fn(() => ({ ready: true })),
    }
    const createQueueRuntime = jest.fn()
    const createLocalRuntime = jest.fn(() => runtime)
    const config = {
        port: 4321,
        clientKey: null,
        authToken: null,
        browser: { retryDelayMs: 1000 },
        queue: { enabled: false },
    }
    const environment = {}

    await main({
        env: environment,
        loadEnvironment: () => {},
        loadConfig: () => config,
        createQueueRuntime,
        createLocalRuntime,
        createApp: () => ({ name: 'app' }),
        createHealthState: () => ({ snapshot: () => ({ ready: true }), setHttpStarted: () => {} }),
        createRequestTracker: () => ({ begin: jest.fn(), waitForInflight: jest.fn() }),
        createLogger: () => ({ info: jest.fn(), error: jest.fn() }),
        createRequestMetrics: () => ({ contentType: 'text/plain', render: () => '' }),
        listen: async () => ({ requestTimeout: 0, close: callback => callback?.() }),
        installLifecycle: () => ({ isShuttingDown: () => false, shutdown: async () => {} }),
        process: { env: environment, on: jest.fn(), exit: jest.fn() },
    })

    expect(createLocalRuntime).toHaveBeenCalledWith({
        config,
        browserRetryDelayMs: 1000,
        logger: expect.any(Object),
        metrics: expect.any(Object),
    })
    expect(createQueueRuntime).not.toHaveBeenCalled()
    expect(runtime.start).toHaveBeenCalledTimes(1)
})
