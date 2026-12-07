const request = require('supertest')

const { createApp } = require('../src/app')
const { createLogger } = require('../src/module/logger')
const { createMetrics } = require('../src/module/metrics')

const notReady = () => Object.assign(new Error('Browser is not ready'), {
    code: 'BROWSER_NOT_READY',
    statusCode: 503,
    retryable: true,
})

function readinessStubs() {
    return {
        producer: {
            submit: async () => { throw notReady() },
        },
        health: {
            isStarted: () => false,
            isReady: () => false,
            isLive: () => true,
            snapshot: () => ({ live: true, started: false, ready: false }),
        },
    }
}

function testApp() {
    const config = {
        clientKey: 'client-key-123',
        authToken: null,
        browserLimit: 20,
        browserTimeoutMs: 100,
        auditHashKey: 'test-audit-key',
    }
    const logger = createLogger({ writer: () => {} })
    return createApp({
        config,
        ...readinessStubs(),
        logger,
        metrics: createMetrics(),
    })
}

test('rejects a request without the configured client key', async () => {
    await request(testApp())
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(401)
})

test('accepts the configured client key before checking browser readiness', async () => {
    await request(testApp())
        .post('/cf-clearance-scraper')
        .set('x-client-key', 'client-key-123')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(503)
})

test.each([
    ['application/json', '{', 400, 'Bad Request'],
    ['application/json', JSON.stringify('x'.repeat(1024 * 1024)), 413, 'Payload Too Large'],
    ['application/json; charset=iso-8859-1', '{}', 415, 'Unsupported Media Type'],
])('returns the public parser error for %s (%#)', async (type, body, code, message) => {
    await request(testApp()).post('/cf-clearance-scraper')
        .set('Content-Type', type)
        .send(body)
        .expect(code, { code, message })
})

test('an unknown route returns 404 even when the body is malformed', async () => {
    await request(testApp()).post('/unknown')
        .type('json')
        .send('{')
        .expect(404, { code: 404, message: 'Not Found' })
})
