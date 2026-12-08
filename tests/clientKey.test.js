const request = require('supertest')

const { createApp } = require('../src/app')

function createFixture({ clientKey = 'client-key-123' } = {}) {
    const producer = {
        submit: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }),
    }
    const app = createApp({
        config: { clientKey, authToken: null },
        producer,
        health: { snapshot: () => ({ ready: true }) },
        metrics: {
            contentType: 'text/plain; version=0.0.4; charset=utf-8',
            render: () => '',
        },
        logger: { info: jest.fn(), error: jest.fn() },
        uuid: () => 'request-client-key',
    })

    return { app, producer }
}

test('rejects a request when CLIENT_KEY is configured and no client key is provided', async () => {
    const { app, producer } = createFixture()

    await request(app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(401, { code: 401, message: 'Unauthorized' })

    expect(producer.submit).not.toHaveBeenCalled()
})

test('rejects an incorrect client key', async () => {
    const { app, producer } = createFixture()

    await request(app)
        .post('/cf-clearance-scraper')
        .set('x-client-key', 'wrong-key')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(401, { code: 401, message: 'Unauthorized' })

    expect(producer.submit).not.toHaveBeenCalled()
})

test.each([
    ['x-client-key header', requestBuilder => requestBuilder.set('x-client-key', 'client-key-123')],
    ['x-api-key header', requestBuilder => requestBuilder.set('x-api-key', 'client-key-123')],
    ['body clientKey', requestBuilder => requestBuilder.send({
        url: 'https://example.com',
        mode: 'source',
        clientKey: 'client-key-123',
    })],
    ['query clientKey', requestBuilder => requestBuilder.query({ clientKey: 'client-key-123' })],
])('accepts CLIENT_KEY from the existing %s location', async (_label, addKey) => {
    const { app, producer } = createFixture()
    let requestBuilder = request(app).post('/cf-clearance-scraper')
    requestBuilder = addKey(requestBuilder)

    if (_label !== 'body clientKey') {
        requestBuilder = requestBuilder.send({ url: 'https://example.com', mode: 'source' })
    }

    await requestBuilder.expect(200, { source: '<html>', code: 200 })
    expect(producer.submit).toHaveBeenCalledTimes(1)
})

test('does not require a client key when CLIENT_KEY is not configured', async () => {
    const { app, producer } = createFixture({ clientKey: null })

    await request(app)
        .post('/cf-clearance-scraper')
        .send({ url: 'https://example.com', mode: 'source' })
        .expect(200)

    expect(producer.submit).toHaveBeenCalledTimes(1)
})
