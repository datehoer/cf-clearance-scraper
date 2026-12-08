const request = require('supertest')

const { createApp } = require('../src/app')

function createHealthApp(health) {
    return createApp({
        config: { clientKey: null, authToken: null },
        producer: { submit: jest.fn() },
        health,
        metrics: {
            contentType: 'text/plain; version=0.0.4; charset=utf-8',
            render: () => '',
        },
        logger: { info: jest.fn(), error: jest.fn() },
    })
}

test('health returns the injected diagnostic snapshot', async () => {
    const diagnostic = {
        ready: true,
        browserReady: true,
        redis: { connected: true, accepting: false },
    }
    const health = { snapshot: jest.fn(() => diagnostic) }
    const app = createHealthApp(health)

    await request(app)
        .get('/health')
        .expect(200, diagnostic)

    expect(health.snapshot).toHaveBeenCalledTimes(1)
})

test.each([
    ['/startupz', 'isStarted', false, 503, { started: false }],
    ['/startupz', 'isStarted', true, 200, { started: true }],
    ['/readyz', 'isReady', false, 503, { ready: false }],
    ['/readyz', 'isReady', true, 200, { ready: true }],
])('%s reflects the dynamic health state', async (
    path,
    method,
    value,
    statusCode,
    body,
) => {
    const health = {
        [method]: jest.fn(() => value),
        snapshot: jest.fn(() => ({})),
    }
    const app = createHealthApp(health)

    await request(app).get(path).expect(statusCode, body)
    expect(health[method]).toHaveBeenCalledTimes(1)
})

test('/livez remains responsive regardless of dependency state', async () => {
    const health = {
        isLive: jest.fn(() => true),
        snapshot: jest.fn(() => ({ ready: false })),
    }
    const app = createHealthApp(health)

    await request(app).get('/livez').expect(200, { live: true })
})

test('/health remains 200 with a safe diagnostic when snapshot collection fails', async () => {
    const health = {
        snapshot: jest.fn(() => {
            throw new Error('redis.internal password=secret')
        }),
    }
    const app = createHealthApp(health)

    const response = await request(app)
        .get('/health')
        .expect(200, { live: true, started: false, ready: false })

    expect(JSON.stringify(response.body)).not.toMatch(/redis\.internal|secret/u)
})
