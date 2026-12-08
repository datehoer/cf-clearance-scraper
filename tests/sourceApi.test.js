const request = require('supertest')
const { createApp } = require('../src/app')
const { createJobExecutor } = require('../src/module/jobExecutor')
const { createLogger } = require('../src/module/logger')

function appFor(submit) {
    return createApp({ config: {}, producer: { submit }, metrics: {}, health: {} })
}

test('returns safe native diagnostics on an unsuccessful request', async () => {
    const error = Object.assign(new Error('The target blocked the cfsolve navigation'), {
        code: 'CFSOLVE_BLOCKED', statusCode: 500, retryable: true,
        errorDetails: { kind: 'blocked', stage: 'solve', upstreamStatus: 403 },
    })
    const response = await request(appFor(async () => { throw error }))
        .post('/cf-clearance-scraper')
        .send({ mode: 'source', engine: 'cfsolve', url: 'https://www.ymca.org/' })
    expect(response.status).toBe(500)
    expect(response.body.errorDetails).toEqual(error.errorDetails)
})

test.each([200, 403, 404, 410, 500])('source API preserves target HTTP %s, HTML and final URL', async status => {
    const result = { code: status, status, source: '<html>Target page</html>', finalUrl: 'https://example.test/final' }
    const response = await request(appFor(async () => result))
        .post('/cf-clearance-scraper').send({ mode: 'source', url: 'https://example.test/old' })
        .timeout({ response: 1000, deadline: 2000 })
    expect(response.status).toBe(status)
    expect(response.body).toEqual(result)
})

test('source API distinguishes unresolved challenge from a target response and exposes no source', async () => {
    const error = Object.assign(new Error('The target challenge did not clear before the deadline'), {
        code: 'SOURCE_CHALLENGE_TIMEOUT', statusCode: 504, retryable: false,
    })
    const response = await request(appFor(async () => { throw error }))
        .post('/cf-clearance-scraper').send({ mode: 'source', url: 'https://example.test/job' })
        .timeout({ response: 1000, deadline: 2000 })
    expect(response.status).toBe(504)
    expect(response.body).toEqual({ code: 504, errorCode: error.code, message: error.message, retryable: false })
    expect(response.body).not.toHaveProperty('source')
})

test('executor joins source diagnostics to worker IDs without logging private URLs', async () => {
    const lines = []
    const executor = createJobExecutor({
        browserManager: { getBrowser: () => ({}), isReady: () => true },
        browserTimeoutMs: 60000,
        logger: createLogger({ writer: line => lines.push(line) }),
        endpoints: { getSource: async (_data, lifecycle) => {
            lifecycle.onDiagnostics({ finalUrl: 'https://final.test/private?token=secret',
                statusCode: 403, challenge: 'cf-mitigated', errorCode: 'SOURCE_CHALLENGE_TIMEOUT' })
            throw Object.assign(new Error('SOURCE_CHALLENGE_TIMEOUT'), {
                code: 'SOURCE_CHALLENGE_TIMEOUT', statusCode: 504, retryable: false,
            })
        } },
    })
    await expect(executor.execute({ mode: 'source', url: 'https://target.test/private?key=secret' }, {
        requestId: 'request-1', jobId: 'job-1', attempt: 1,
    })).rejects.toMatchObject({ code: 'SOURCE_CHALLENGE_TIMEOUT' })
    expect(JSON.parse(lines[0])).toMatchObject({ requestId: 'request-1', jobId: 'job-1', attempt: 1,
        outcome: 'failure', urlHostname: 'target.test', finalUrlHostname: 'final.test', statusCode: 403 })
    expect(lines[0]).not.toMatch(/private|secret/)
})
