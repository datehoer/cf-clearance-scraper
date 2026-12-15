const request = require('supertest')

const { createApp } = require('../src/app')
const validate = require('../src/module/reqValidate')

test('accepts the portal action for minimal Turnstile rendering', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'turnstile-min',
        siteKey: 'test-site-key', action: 'portal',
    })).toBe(true)
})

test.each(['', 'a'.repeat(33), 'portal<script>', 1])('rejects invalid Turnstile action %p', action => {
    expect(validate({
        url: 'https://portal.example/', mode: 'turnstile-min',
        siteKey: 'test-site-key', action,
    })).not.toBe(true)
})

test.each(['source', 'turnstile-max', 'waf-session'])('rejects an ignored action in %s mode', mode => {
    expect(validate({ url: 'https://portal.example/', mode, action: 'portal' })).not.toBe(true)
})

test.each(['http', 'https', 'socks5'])('accepts the %s proxy scheme on the browser engine', scheme => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source',
        proxy: { host: 'proxy.test', port: 8080, scheme },
    })).toBe(true)
})

test('treats a proxy without a scheme as HTTP', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source',
        proxy: { host: 'proxy.test', port: 8080 },
    })).toBe(true)
})

test('rejects an unknown proxy scheme', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source',
        proxy: { host: 'proxy.test', port: 8080, scheme: 'socks7' },
    })).not.toBe(true)
})

test('rejects SOCKS5 proxy credentials that Firefox cannot use', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source',
        proxy: { host: 'proxy.test', port: 6666, scheme: 'socks5', username: 'user', password: 'pass' },
    })).not.toBe(true)
})

test('keeps HTTP proxy credentials valid', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source',
        proxy: { host: 'proxy.test', port: 6666, scheme: 'http', username: 'user', password: 'pass' },
    })).toBe(true)
})

test('rejects a non-HTTP proxy scheme for the cfsolve engine', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source', engine: 'cfsolve',
        proxy: { host: 'proxy.test', port: 6666, scheme: 'socks5' },
    })).not.toBe(true)
})

test('accepts an HTTP proxy scheme for the cfsolve engine', () => {
    expect(validate({
        url: 'https://portal.example/', mode: 'source', engine: 'cfsolve',
        proxy: { host: 'proxy.test', port: 8080, scheme: 'http' },
    })).toBe(true)
})

function createFixture({ authToken = 'auth-secret' } = {}) {
    const producer = {
        submit: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }),
    }
    const app = createApp({
        config: { clientKey: null, authToken },
        producer,
        health: { snapshot: () => ({ ready: true }) },
        metrics: {
            contentType: 'text/plain; version=0.0.4; charset=utf-8',
            render: () => '',
        },
        logger: { info: jest.fn(), error: jest.fn() },
        uuid: () => 'request-validation',
    })

    return { app, producer }
}

test('returns schema details for invalid input before authentication or queue admission', async () => {
    const { app, producer } = createFixture()

    const response = await request(app)
        .post('/cf-clearance-scraper')
        .send({ mode: 'not-a-mode' })
        .expect(400)

    expect(response.body).toMatchObject({
        code: 400,
        message: 'Bad Request',
        schema: expect.any(Array),
    })
    expect(producer.submit).not.toHaveBeenCalled()
})

test('accepts browser and vm engines only for waf-session', async () => {
    const { app, producer } = createFixture()

    for (const engine of ['browser', 'vm']) {
        producer.submit.mockResolvedValueOnce({
            cookies: [], headers: {}, engine_used: engine, code: 200,
        })
        await request(app)
            .post('/cf-clearance-scraper')
            .send({
                url: 'https://example.com', mode: 'waf-session', engine,
                authToken: 'auth-secret',
            })
            .expect(200)
    }

    await request(app)
        .post('/cf-clearance-scraper')
        .send({
            url: 'https://example.com', mode: 'source', engine: 'vm',
            authToken: 'auth-secret',
        })
        .expect(400)
})

test('rejects a proxy for the VM engine before queue admission', async () => {
    const { app, producer } = createFixture()

    const response = await request(app)
        .post('/cf-clearance-scraper')
        .send({
            url: 'https://example.com',
            mode: 'waf-session',
            engine: 'vm',
            proxy: { host: 'proxy.test', port: 8080 },
            authToken: 'auth-secret',
        })
        .expect(400)

    expect(response.body).toMatchObject({ code: 400, message: 'Bad Request' })
    expect(producer.submit).not.toHaveBeenCalled()
})

test('returns a safe JSON 400 response for malformed JSON', async () => {
    const { app, producer } = createFixture()

    await request(app)
        .post('/cf-clearance-scraper')
        .set('content-type', 'application/json')
        .send('{"mode":')
        .expect(400, { code: 400, message: 'Bad Request' })

    expect(producer.submit).not.toHaveBeenCalled()
})

test('checks AUTH_TOKEN only against body authToken', async () => {
    const { app, producer } = createFixture()

    await request(app)
        .post('/cf-clearance-scraper')
        .set('authorization', 'Bearer auth-secret')
        .query({ authToken: 'auth-secret' })
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(401, { code: 401, message: 'Unauthorized' })

    expect(producer.submit).not.toHaveBeenCalled()
})

test('accepts uppercase AUTH_TOKEN configuration through body authToken', async () => {
    const { app, producer } = createFixture()
    const body = {
        url: 'https://example.com',
        mode: 'source',
        authToken: 'auth-secret',
    }

    await request(app)
        .post('/cf-clearance-scraper')
        .send(body)
        .expect(200, { source: '<html>', code: 200 })

    expect(producer.submit).toHaveBeenCalledWith(body, expect.objectContaining({
        signal: expect.any(AbortSignal),
        requestId: 'request-validation',
    }))
})
