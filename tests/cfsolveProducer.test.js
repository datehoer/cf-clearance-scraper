const request = require('supertest')
const { createCfsolveProducer } = require('../src/module/cfsolveProducer')
const { cfsolveError } = require('../src/module/cfsolveErrors')
const { createApp } = require('../src/app')
const { createLogger } = require('../src/module/logger')
const { createBoundedJobRunner } = require('../src/module/boundedJobRunner')

const data = { mode: 'source', engine: 'cfsolve', url: 'https://www.ymca.org/get-involved/careers/opportunities/open-positions?page=24' }
const browserResult = { source: '<h1>Jobs</h1>', code: 200, status: 200, finalUrl: data.url }
function fixture() {
    let now = 1000
    const nativeProducer = { submit: jest.fn().mockRejectedValue(cfsolveError('CFSOLVE_REJECTED', { stage: 'probes' })) }
    const browserProducer = { submit: jest.fn().mockResolvedValue(browserResult) }
    const lines = []
    const producer = createCfsolveProducer({ nativeProducer, browserProducer, requestDeadlineMs: 80000,
        clock: { now: () => now }, logger: createLogger({ writer: x => lines.push(JSON.parse(x)) }) })
    return { producer, nativeProducer, browserProducer, lines, advance: ms => { now += ms } }
}

test('native success including genuine 404/410 never starts browser recovery', async () => {
    for (const code of [200, 404, 410]) {
        const f = fixture(); const result = { ...browserResult, code, status: code, engine_used: 'cfsolve' }
        f.nativeProducer.submit.mockResolvedValue(result)
        await expect(f.producer.submit(data)).resolves.toEqual(result)
        expect(f.browserProducer.submit).not.toHaveBeenCalled()
    }
})

test('reuses the original proxy, URL, signal and request ID while spending one total budget', async () => {
    const f = fixture()
    const proxy = { host: 'proxy.test', port: 80, username: 'private-user', password: 'private-password' }
    const input = { ...data, proxy }; const before = JSON.stringify(input)
    const signal = new AbortController().signal
    f.nativeProducer.submit.mockImplementation(async () => { f.advance(15000); throw cfsolveError('CFSOLVE_BLOCKED', { stage: 'solve', upstreamStatus: 403 }) })
    const result = await f.producer.submit(input, { signal, requestId: 'request-1', requestTimeoutMs: 70000 })
    expect(f.nativeProducer.submit).toHaveBeenCalledWith(input, { signal, requestId: 'request-1', requestTimeoutMs: 35000 })
    expect(f.browserProducer.submit).toHaveBeenCalledWith({ mode: 'source', url: data.url, proxy }, { signal, requestId: 'request-1', requestTimeoutMs: 55000 })
    expect(result).toMatchObject({ engine_used: 'browser', fallback: { attempted: true,
        error: { errorCode: 'CFSOLVE_BLOCKED', errorDetails: { upstreamStatus: 403 } } } })
    expect(JSON.stringify(input)).toBe(before)
    expect(f.lines).toContainEqual(expect.objectContaining({ event: 'cfsolve_fallback_started', requestId: 'request-1', upstreamStatus: 403, stage: 'solve' }))
    expect(JSON.stringify(f.lines)).not.toMatch(/private-user|private-password|page=24/)
})

test.each(['CFSOLVE_NETWORK', 'CFSOLVE_CONFIG', 'CFSOLVE_UNSUPPORTED', 'CFSOLVE_TIMEOUT', 'CFSOLVE_CHALLENGE_REMAINED', 'REQUEST_TIMEOUT', 'QUEUE_FULL'])('recovers %s through the browser once', async code => {
    const f = fixture(); f.nativeProducer.submit.mockRejectedValue(Object.assign(new Error('private failure'), { code }))
    await expect(f.producer.submit(data)).resolves.toMatchObject({ engine_used: 'browser' })
    expect(f.browserProducer.submit).toHaveBeenCalledTimes(1)
})

test('does not start recovery for cancellation or a rejected origin', async () => {
    for (const code of ['REQUEST_ABORTED', 'CFSOLVE_REDIRECT']) {
        const f = fixture(); const error = Object.assign(new Error('cancelled'), { code })
        f.nativeProducer.submit.mockRejectedValue(error)
        await expect(f.producer.submit(data)).rejects.toBe(error)
        expect(f.browserProducer.submit).not.toHaveBeenCalled()
    }
    const f = fixture(); const controller = new AbortController()
    f.nativeProducer.submit.mockImplementation(async () => { controller.abort(); throw cfsolveError('CFSOLVE_NETWORK') })
    await expect(f.producer.submit(data, { signal: controller.signal })).rejects.toMatchObject({ code: 'CFSOLVE_NETWORK' })
    expect(f.browserProducer.submit).not.toHaveBeenCalled()
})

test('invalid transport URLs stay rejected while callers assess recovery redirect identity', async () => {
    const f = fixture()
    await expect(f.producer.submit({ ...data, url: 'http://example.test/' })).rejects.toMatchObject({ code: 'CFSOLVE_REJECTED' })
    expect(f.browserProducer.submit).not.toHaveBeenCalled()
    f.browserProducer.submit.mockResolvedValue({ ...browserResult, finalUrl: 'https://careers.progressive.com/' })
    await expect(f.producer.submit({ ...data, url: 'https://careers.hcahealthcare.com/jobs/123' })).resolves.toMatchObject({
        engine_used: 'browser', finalUrl: 'https://careers.progressive.com/', fallback: { attempted: true },
    })
})

test.each(['http://example.test/', 'https://user:password@example.test/'])('rejects invalid recovery transport %s', async finalUrl => {
    const f = fixture()
    f.browserProducer.submit.mockResolvedValue({ ...browserResult, finalUrl })
    await expect(f.producer.submit(data)).rejects.toMatchObject({ code: 'CFSOLVE_REDIRECT' })
})

test('never submits a browser job after the shared deadline', async () => {
    const f = fixture()
    f.nativeProducer.submit.mockImplementation(async () => { f.advance(80001); throw cfsolveError('CFSOLVE_UNSUPPORTED') })
    await expect(f.producer.submit(data)).rejects.toMatchObject({ code: 'CFSOLVE_TIMEOUT',
        fallback: { attempted: false, error: { errorCode: 'CFSOLVE_UNSUPPORTED' } } })
    expect(f.browserProducer.submit).not.toHaveBeenCalled()
})

test('HTTP returns both failures, and returns actual engine and native cause after recovery', async () => {
    const f = fixture()
    const app = createApp({ config: { clientKey: 'fixture' }, producer: f.producer, health: {}, metrics: {} })
    const browserError = Object.assign(new Error('The browser operation timed out'), { code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true })
    f.browserProducer.submit.mockRejectedValueOnce(browserError)
    const response = await request(app).post('/cf-clearance-scraper').set('x-client-key', 'fixture').send(data)
    expect(response.status).toBe(504)
    expect(response.body).toMatchObject({ errorCode: 'BROWSER_TIMEOUT', engine_used: 'browser',
        fallback: { error: { errorCode: 'CFSOLVE_REJECTED', errorDetails: { stage: 'probes' } } } })
    const success = await request(app).post('/cf-clearance-scraper').set('x-client-key', 'fixture').send(data)
    expect(success.status).toBe(200)
    expect(success.body).toMatchObject({ source: browserResult.source, engine_used: 'browser',
        fallback: { error: { errorCode: 'CFSOLVE_REJECTED' } } })
})

test('real runner deadlines bound both stages and release cancelled execution', async () => {
    jest.useFakeTimers()
    try {
        const execute = jest.fn((_data, { signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }))
        const nativeProducer = createBoundedJobRunner({ execute, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 80 })
        const browserProducer = createBoundedJobRunner({ execute, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 80 })
        const producer = createCfsolveProducer({ nativeProducer, browserProducer, requestDeadlineMs: 80 })
        const result = producer.submit(data)
        const assertion = expect(result).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT',
            fallback: { attempted: true, error: { errorCode: 'CFSOLVE_TIMEOUT' } } })
        await jest.advanceTimersByTimeAsync(39)
        expect(execute).toHaveBeenCalledTimes(1)
        await jest.advanceTimersByTimeAsync(2)
        expect(execute).toHaveBeenCalledTimes(2)
        await jest.advanceTimersByTimeAsync(39)
        await assertion
        expect(execute.mock.calls[0][1].signal.aborted).toBe(true)
        expect(execute.mock.calls[1][1].signal.aborted).toBe(true)
        expect(jest.getTimerCount()).toBe(0)
    } finally { jest.useRealTimers() }
})
