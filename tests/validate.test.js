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
        clientKey: null,
        authToken: 'auth-token-123',
        browserLimit: 20,
        browserTimeoutMs: 100,
        auditHashKey: 'test-audit-key',
    }
    return createApp({
        config,
        ...readinessStubs(),
        logger: createLogger({ writer: () => {} }),
        metrics: createMetrics(),
    })
}

test('rejects a request without the configured auth token', async () => {
    await request(testApp())
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(401)
})

test('checks readiness after a valid auth token', async () => {
    await request(testApp())
        .post('/cf-clearance-scraper')
        .send({
            url: 'https://example.com',
            mode: 'source',
            authToken: 'auth-token-123',
        })
        .expect(503)
})
