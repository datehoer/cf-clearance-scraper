const { createJobProducer } = require('../src/queue/jobProducer')

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

function track(promise) {
    const state = { settled: false, status: null, value: undefined }
    const completion = promise.then(
        value => {
            Object.assign(state, { settled: true, status: 'fulfilled', value })
            return state
        },
        error => {
            Object.assign(state, { settled: true, status: 'rejected', value: error })
            return state
        },
    )
    return { state, completion }
}

async function flushPromises(attempts = 8) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        await Promise.resolve()
    }
}

function makeFixture(overrides = {}) {
    const waiting = deferred()
    const job = overrides.job || {
        id: 'request-1',
        attemptsMade: 0,
        attemptsStarted: 0,
        waitUntilFinished: jest.fn(() => waiting.promise),
        getState: jest.fn().mockResolvedValue('waiting'),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const queue = overrides.queue || {
        getWaitingCount: jest.fn().mockResolvedValue(0),
        add: jest.fn().mockResolvedValue(job),
        getJob: jest.fn().mockResolvedValue(job),
    }
    const queueEvents = overrides.queueEvents || { name: 'queue-events' }
    const redis = overrides.redis || { set: jest.fn().mockResolvedValue('OK') }
    const redisHealth = overrides.redisHealth || { isAccepting: jest.fn(() => true) }
    const codec = overrides.codec || {
        encodePayload: jest.fn().mockResolvedValue({
            version: 1,
            cipher: 'aes-256-gcm',
            data: 'encrypted',
        }),
    }
    const resultStore = overrides.resultStore || {
        take: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }),
    }
    const clock = overrides.clock || { now: () => Date.now() }
    const uuid = overrides.uuid || jest.fn(() => 'request-1')
    const logger = overrides.logger || { info: jest.fn(), error: jest.fn() }
    const { submit } = createJobProducer({
        queue,
        queueEvents,
        redis,
        redisHealth,
        codec,
        resultStore,
        prefix: 'cfcs',
        maxWaiting: 100,
        queueWaitTimeoutMs: 110000,
        requestDeadlineMs: 175000,
        sourceRequestDeadlineMs: 175000,
        sourceQueueWaitTimeoutMs: 110000,
        attempts: 2,
        backoffMs: 1000,
        clock,
        uuid,
        logger,
        ...overrides.dependencies,
    })

    return {
        submit,
        waiting,
        job,
        queue,
        queueEvents,
        redis,
        redisHealth,
        codec,
        resultStore,
        clock,
        uuid,
        logger,
    }
}

test('a caller budget shortens the same persisted absolute deadline', async () => {
    const f = makeFixture()
    const submission = f.submit({ mode: 'turnstile-min', url: 'https://example.test' },
        { requestId: 'request-1', requestTimeoutMs: 3000 })
    await flushPromises()
    expect(f.queue.add.mock.calls[0][1].deadlineAt).toBe(4000)
    f.waiting.resolve({ resultKey: 'result-1' })
    await submission
})

test.each([['turnstile-min',175000],['source',80000]])('caller cannot enlarge the configured %s deadline', async (mode,limit) => {
    const f = makeFixture({dependencies:{sourceRequestDeadlineMs:80000}})
    f.waiting.resolve({})
    await f.submit({mode}, {requestTimeoutMs:900000})
    expect(f.queue.add.mock.calls[0][1].deadlineAt).toBe(1000+limit)
})

test('caller budget expires active work and writes cancellation before the global deadline', async () => {
    const f = makeFixture()
    f.job.getState.mockResolvedValue('active')
    const pending = track(f.submit({mode:'turnstile-min'},{requestTimeoutMs:500}))
    await jest.advanceTimersByTimeAsync(500)
    expect((await pending.completion).value.code).toBe('REQUEST_TIMEOUT')
    expect(f.redis.set).toHaveBeenCalledWith('cfcs:cancel:request-1','1','EX',175)
    expect(f.job.remove).not.toHaveBeenCalled()
})

async function capturedError(promise) {
    try {
        await promise
    } catch (error) {
        return error
    }
    throw new Error('Expected promise to reject')
}

beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
})

afterEach(() => {
    jest.useRealTimers()
})

test('source defaults expire active work at 80 seconds and mark it cancelled', async () => {
    const f = makeFixture({ dependencies: { sourceRequestDeadlineMs: undefined, sourceQueueWaitTimeoutMs: undefined } })
    f.job.getState.mockResolvedValue('active')
    const pending = track(f.submit({ mode: 'source' }))
    await jest.advanceTimersByTimeAsync(80000)
    expect((await pending.completion).value).toMatchObject({ code: 'REQUEST_TIMEOUT' })
    expect(f.queue.add.mock.calls[0][1].deadlineAt).toBe(81000)
    expect(f.queue.add.mock.calls[0][2].attempts).toBe(1)
    expect(f.redis.set).toHaveBeenCalledTimes(1)
})

test('source defaults remove unstarted work after 10 seconds', async () => {
    const f = makeFixture({ dependencies: { sourceRequestDeadlineMs: undefined, sourceQueueWaitTimeoutMs: undefined } })
    const pending = track(f.submit({ mode: 'source' }))
    await jest.advanceTimersByTimeAsync(10000)
    expect((await pending.completion).value).toMatchObject({ code: 'QUEUE_TIMEOUT' })
    expect(f.job.remove).toHaveBeenCalledTimes(1)
})

test('other modes keep the configured request deadline and retry count', async () => {
    const f = makeFixture({ dependencies: { sourceRequestDeadlineMs: undefined, sourceQueueWaitTimeoutMs: undefined } })
    f.waiting.resolve({})
    await f.submit({ mode: 'waf-session' })
    expect(f.queue.add.mock.calls[0][1].deadlineAt).toBe(176000)
    expect(f.queue.add.mock.calls[0][2].attempts).toBe(2)
})

test('preserves non-retryable budget exhaustion through the BullMQ failure message', async () => {
    const f = makeFixture()
    const pending = track(f.submit({ mode: 'turnstile-min' }))
    f.waiting.reject(new Error('Insufficient time remaining for a retry'))
    expect((await pending.completion).value).toMatchObject({
        code: 'RETRY_BUDGET_EXHAUSTED', statusCode: 504, retryable: false,
    })
})

test.each(['SOURCE_CHALLENGE_TIMEOUT', 'SOURCE_NAVIGATION_FAILED'])('preserves safe %s classification across BullMQ', async code => {
    const f = makeFixture()
    const pending = capturedError(f.submit({ mode: 'source' }))
    f.waiting.reject(new Error(code))
    expect(await pending).toMatchObject({ code, statusCode: 504, retryable: false })
})

test('factory exposes a producer object with a submit method', () => {
    const producer = createJobProducer({
        queue: {},
        queueEvents: {},
        redis: {},
        redisHealth: {},
        codec: {},
        resultStore: {},
        prefix: 'cfcs',
        maxWaiting: 100,
        queueWaitTimeoutMs: 110000,
        requestDeadlineMs: 175000,
        sourceRequestDeadlineMs: 175000,
        sourceQueueWaitTimeoutMs: 110000,
        attempts: 2,
        backoffMs: 1000,
    })

    expect(producer).toEqual({ submit: expect.any(Function) })
})

test('logs enqueue and total completion without request payload or credentials', async () => {
    const logger = { info: jest.fn(), error: jest.fn() }
    const fixture = makeFixture({ logger })
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })

    await expect(fixture.submit({
        mode: 'source',
        url: 'https://example.test/private?token=secret',
        clientKey: 'client-secret',
        authToken: 'auth-secret',
    }, { requestId: 'request-1' })).resolves.toEqual({ source: '<html>', code: 200 })

    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'job_enqueued',
        requestId: 'request-1',
        jobId: 'request-1',
        mode: 'source',
    }))
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'queue_request_completed',
        requestId: 'request-1',
        jobId: 'request-1',
        mode: 'source',
        outcome: 'success',
    }))
    const logged = JSON.stringify(logger.info.mock.calls)
    expect(logged).not.toContain('example.test')
    expect(logged).not.toContain('client-secret')
    expect(logged).not.toContain('auth-secret')
    expect(logged).not.toContain('<html>')
})

test('rejects non-accepting Redis before queue admission, encoding, or add', async () => {
    const fixture = makeFixture({
        redisHealth: { isAccepting: jest.fn(() => false) },
    })

    const error = await capturedError(fixture.submit({ mode: 'source' }))

    expect(error).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(fixture.queue.getWaitingCount).not.toHaveBeenCalled()
    expect(fixture.codec.encodePayload).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('rejects at the soft waiting limit without adding a job', async () => {
    const fixture = makeFixture({
        queue: {
            getWaitingCount: jest.fn().mockResolvedValue(100),
            add: jest.fn(),
        },
    })

    const error = await capturedError(fixture.submit({ mode: 'source' }))

    expect(error).toMatchObject({ code: 'QUEUE_FULL', statusCode: 429, retryable: true })
    expect(fixture.codec.encodePayload).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('adds one versioned encrypted job with the absolute deadline and retention policy', async () => {
    const fixture = makeFixture()
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const data = {
        mode: 'source',
        url: 'https://example.com',
        siteKey: 'site-key',
        proxy: { host: 'proxy.internal' },
    }

    await expect(fixture.submit(data)).resolves.toEqual({ source: '<html>', code: 200 })

    expect(fixture.codec.encodePayload).toHaveBeenCalledWith(data)
    expect(fixture.queue.add).toHaveBeenCalledWith(
        'browser-job',
        {
            version: 1,
            payload: {
                version: 1,
                cipher: 'aes-256-gcm',
                data: 'encrypted',
            },
            createdAt: 1000,
            deadlineAt: 176000,
            requestId: 'request-1',
        },
        {
            jobId: 'request-1',
            attempts: 1,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: { age: 300, count: 1000 },
            removeOnFail: { age: 86400, count: 10000 },
        },
    )
    expect(fixture.job.waitUntilFinished).toHaveBeenCalledWith(fixture.queueEvents, 175000)
    expect(jest.getTimerCount()).toBe(0)
})

test('uses the injected UUID as the default request id', async () => {
    const fixture = makeFixture()
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })

    await fixture.submit({ mode: 'source' })

    expect(fixture.uuid).toHaveBeenCalledTimes(1)
    expect(fixture.queue.add.mock.calls[0][2].jobId).toBe('request-1')
})

test('takes a completed result exactly once using the BullMQ job id', async () => {
    const fixture = makeFixture()
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })

    const result = await fixture.submit({ mode: 'source' }, { requestId: 'request-1' })

    expect(result).toEqual({ source: '<html>', code: 200 })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(fixture.resultStore.take).toHaveBeenCalledWith('request-1')
})

test('does not register a BullMQ wait with zero TTL when add reaches the deadline', async () => {
    const job = {
        id: 'request-1',
        waitUntilFinished: jest.fn().mockRejectedValue(new Error('ttl=0 has no timeout')),
        getState: jest.fn().mockResolvedValue('waiting'),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const queue = {
        getWaitingCount: jest.fn().mockResolvedValue(0),
        add: jest.fn().mockImplementation(async () => {
            jest.setSystemTime(176000)
            return job
        }),
    }
    const fixture = makeFixture({ job, queue })

    const error = await capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    expect(error).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    expect(job.waitUntilFinished).not.toHaveBeenCalled()
    expect(job.remove).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('removes a still-waiting job at the queue wait timeout and returns 429 promptly', async () => {
    const removal = deferred()
    const cancellationWrite = deferred()
    const fixture = makeFixture({
        redis: { set: jest.fn(() => cancellationWrite.promise) },
    })
    const freshJob = {
        id: 'request-1',
        attemptsMade: 0,
        attemptsStarted: 0,
        getState: jest.fn().mockResolvedValue('waiting'),
    }
    fixture.queue.getJob.mockResolvedValue(freshJob)
    fixture.job.remove.mockImplementation(() => removal.promise)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    const outcome = await submitted.completion

    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({
        code: 'QUEUE_TIMEOUT',
        statusCode: 429,
        retryable: true,
    })
    expect(fixture.job.getState).toHaveBeenCalledTimes(1)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(2)
    expect(fixture.queue.getJob).toHaveBeenNthCalledWith(1, 'request-1')
    expect(fixture.queue.getJob).toHaveBeenNthCalledWith(2, 'request-1')
    expect(freshJob.getState).toHaveBeenCalledTimes(1)
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)

    removal.reject(new Error('late remove failed at redis://user:password@redis.internal'))
    await flushPromises()
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledWith(
        'cfcs:cancel:request-1',
        '1',
        'EX',
        175,
    )

    cancellationWrite.reject(new Error('late cancellation SET failure'))
    fixture.waiting.reject(new Error('late wait failure containing encrypted payload'))
    await flushPromises()
    expect(submitted.state.value).toBe(outcome.value)
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
})

test.each(['delayed', 'waiting'])(
    'keeps an already-started %s retry pending after the initial queue timeout',
    async state => {
        const fixture = makeFixture()
        fixture.job.getState.mockResolvedValue(state)
        const freshJob = {
            id: 'request-1',
            attemptsMade: 1,
            attemptsStarted: 1,
            getState: jest.fn().mockResolvedValue(state),
        }
        fixture.queue.getJob.mockResolvedValue(freshJob)
        const submitted = track(fixture.submit({ mode: 'source' }))
        await flushPromises()

        await jest.advanceTimersByTimeAsync(110000)

        expect(submitted.state.settled).toBe(false)
        expect(fixture.queue.getJob).toHaveBeenCalledTimes(1)
        expect(fixture.queue.getJob).toHaveBeenCalledWith('request-1')
        expect(freshJob.getState).toHaveBeenCalledTimes(1)
        expect(fixture.job.remove).not.toHaveBeenCalled()
        expect(fixture.redis.set).not.toHaveBeenCalled()

        fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
        const outcome = await submitted.completion
        expect(outcome).toMatchObject({
            status: 'fulfilled',
            value: { source: '<html>', code: 200 },
        })
        expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    },
)

test('rechecks retry metadata after a worker starts between queue snapshots', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('waiting')
    const firstSnapshot = {
        id: 'request-1',
        attemptsMade: 0,
        attemptsStarted: 0,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    const latestSnapshot = {
        id: 'request-1',
        attemptsMade: 1,
        attemptsStarted: 1,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    fixture.queue.getJob
        .mockResolvedValueOnce(firstSnapshot)
        .mockResolvedValueOnce(latestSnapshot)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)

    expect(submitted.state.settled).toBe(false)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(2)
    expect(firstSnapshot.getState).toHaveBeenCalledTimes(1)
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).not.toHaveBeenCalled()

    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const outcome = await submitted.completion
    expect(outcome).toMatchObject({
        status: 'fulfilled',
        value: { source: '<html>', code: 200 },
    })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps waiting when retry metadata disappears during the final queue snapshot', async () => {
    const fixture = makeFixture()
    const firstSnapshot = {
        id: 'request-1',
        attemptsMade: 0,
        attemptsStarted: 0,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    fixture.queue.getJob
        .mockResolvedValueOnce(firstSnapshot)
        .mockResolvedValueOnce(null)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)

    expect(submitted.state.settled).toBe(false)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(2)
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).not.toHaveBeenCalled()

    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const outcome = await submitted.completion
    expect(outcome).toMatchObject({
        status: 'fulfilled',
        value: { source: '<html>', code: 200 },
    })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('maps a final retry metadata lookup failure to a safe Redis error', async () => {
    const fixture = makeFixture()
    const firstSnapshot = {
        id: 'request-1',
        attemptsMade: 0,
        attemptsStarted: 0,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    fixture.queue.getJob
        .mockResolvedValueOnce(firstSnapshot)
        .mockRejectedValueOnce(
            new Error('GET redis://user:redis-secret@redis.internal:6379/5'),
        )
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    const outcome = await submitted.completion

    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(outcome.value.message).not.toContain('redis-secret')
    expect(outcome.value.message).not.toContain('redis.internal')
    expect(outcome.value.cause).toBeUndefined()
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
})

test('maps a fresh retry metadata lookup failure to a safe Redis error', async () => {
    const fixture = makeFixture()
    fixture.queue.getJob.mockRejectedValue(
        new Error('GET redis://user:redis-secret@redis.internal:6379/5'),
    )
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    const outcome = await submitted.completion

    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(outcome.value.message).not.toContain('redis-secret')
    expect(outcome.value.message).not.toContain('redis.internal')
    expect(outcome.value.cause).toBeUndefined()
    expect(fixture.queue.getJob).toHaveBeenCalledWith('request-1')
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps waiting when the job disappears during initial queue inspection', async () => {
    const fixture = makeFixture()
    fixture.queue.getJob.mockResolvedValue(null)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)

    expect(submitted.state.settled).toBe(false)
    expect(fixture.queue.getJob).toHaveBeenCalledWith('request-1')
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).not.toHaveBeenCalled()

    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const outcome = await submitted.completion
    expect(outcome).toMatchObject({
        status: 'fulfilled',
        value: { source: '<html>', code: 200 },
    })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('an already-started delayed retry remains removable at the absolute deadline', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('delayed')
    const freshJob = {
        id: 'request-1',
        attemptsMade: 1,
        attemptsStarted: 1,
        getState: jest.fn().mockResolvedValue('delayed'),
    }
    fixture.queue.getJob.mockResolvedValue(freshJob)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    expect(submitted.state.settled).toBe(false)
    expect(fixture.job.remove).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(65000)
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps an active job after 110 seconds and still returns a later completion', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('active')
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)

    expect(submitted.state.settled).toBe(false)
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).not.toHaveBeenCalled()

    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const outcome = await submitted.completion
    expect(outcome).toMatchObject({ status: 'fulfilled', value: { source: '<html>', code: 200 } })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('cancels an active job at the absolute request deadline without deleting it', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('active')
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(175000)
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledWith(
        'cfcs:cancel:request-1',
        '1',
        'EX',
        175,
    )
    expect(jest.getTimerCount()).toBe(0)
})

test('removes a waiting-like job when the absolute deadline wins', async () => {
    const fixture = makeFixture({
        dependencies: { queueWaitTimeoutMs: 200000, sourceQueueWaitTimeoutMs: 200000 },
    })
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(175000)
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test.each(['waiting', 'prioritized', 'delayed'])(
    'client abort removes a %s job and returns stable 499',
    async state => {
        const controller = new AbortController()
        const fixture = makeFixture()
        fixture.job.getState.mockResolvedValue(state)
        const submitted = track(fixture.submit(
            { mode: 'source' },
            { signal: controller.signal, requestId: 'request-1' },
        ))
        await flushPromises()

        controller.abort()
        const outcome = await submitted.completion
        await flushPromises()

        expect(outcome.value).toMatchObject({
            code: 'REQUEST_ABORTED',
            statusCode: 499,
            retryable: false,
        })
        expect(fixture.job.remove).toHaveBeenCalledTimes(1)
        expect(fixture.redis.set).not.toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
    },
)

test('client abort falls back to a cancellation marker when waiting removal loses the lock race', async () => {
    const controller = new AbortController()
    const removal = deferred()
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('waiting')
    fixture.job.remove.mockImplementation(() => removal.promise)
    const submitted = track(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal, requestId: 'request-1' },
    ))
    await flushPromises()

    controller.abort()
    const outcome = await submitted.completion
    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(fixture.redis.set).not.toHaveBeenCalled()

    removal.reject(new Error('Job request-1 could not be removed because it is locked'))
    await flushPromises()

    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledWith(
        'cfcs:cancel:request-1',
        '1',
        'EX',
        175,
    )
    expect(submitted.state.value).toBe(outcome.value)
    expect(jest.getTimerCount()).toBe(0)
})

test('client abort marks an active job with the configured request-budget TTL', async () => {
    const controller = new AbortController()
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('active')
    const submitted = track(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal, requestId: 'request-1' },
    ))
    await flushPromises()

    controller.abort()
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(fixture.job.remove).not.toHaveBeenCalled()
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledWith(
        'cfcs:cancel:request-1',
        '1',
        'EX',
        175,
    )
    expect(jest.getTimerCount()).toBe(0)
})

test('a pre-aborted request performs no health, queue, or codec work', async () => {
    const controller = new AbortController()
    controller.abort()
    const fixture = makeFixture()

    const error = await capturedError(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal },
    ))

    expect(error).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(fixture.redisHealth.isAccepting).not.toHaveBeenCalled()
    expect(fixture.queue.getWaitingCount).not.toHaveBeenCalled()
    expect(fixture.codec.encodePayload).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test.each([
    ['waiting count', {
        queue: {
            getWaitingCount: jest.fn().mockRejectedValue(
                new Error('connect ECONNREFUSED redis://user:secret@redis.internal:6379/5'),
            ),
            add: jest.fn(),
        },
    }],
    ['queue add', {
        queue: {
            getWaitingCount: jest.fn().mockResolvedValue(0),
            add: jest.fn().mockRejectedValue(
                new Error('redis://user:secret@redis.internal:6379/5 payload=https://private.example'),
            ),
        },
    }],
])('maps a %s failure to a safe Redis error', async (_label, overrides) => {
    const fixture = makeFixture(overrides)

    const error = await capturedError(fixture.submit({
        mode: 'source',
        url: 'https://private.example',
    }))

    expect(error).toMatchObject({ code: 'REDIS_UNAVAILABLE', statusCode: 503, retryable: true })
    expect(error.message).not.toContain('redis.internal')
    expect(error.message).not.toContain('secret')
    expect(error.message).not.toContain('private.example')
    expect(error.cause).toBeUndefined()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps a Redis health check exception safely before queue work', async () => {
    const fixture = makeFixture({
        redisHealth: {
            isAccepting: jest.fn(() => {
                throw new Error('redis://user:secret@redis.internal:6379/5')
            }),
        },
    })

    const error = await capturedError(fixture.submit({ mode: 'source' }))

    expect(error).toMatchObject({ code: 'REDIS_UNAVAILABLE', statusCode: 503 })
    expect(error.message).not.toContain('redis.internal')
    expect(fixture.queue.getWaitingCount).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
})

test('maps payload encoding failures to a safe code-less HTTP 500', async () => {
    const fixture = makeFixture({
        codec: {
            encodePayload: jest.fn().mockRejectedValue(
                new Error('could not encode authToken=secret for https://private.example'),
            ),
        },
    })

    const error = await capturedError(fixture.submit({
        mode: 'source',
        url: 'https://private.example',
        authToken: 'secret',
    }))

    expect(error).toMatchObject({ statusCode: 500, retryable: false })
    expect(Object.prototype.hasOwnProperty.call(error, 'code')).toBe(false)
    expect(error.message).not.toContain('secret')
    expect(error.message).not.toContain('private.example')
    expect(error.cause).toBeUndefined()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps a pre-deadline BullMQ failure to a safe code-less HTTP 500', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({
        mode: 'source',
        url: 'https://private.example',
    }))
    await flushPromises()

    fixture.waiting.reject(
        new Error('worker failed for https://private.example with authToken=secret'),
    )
    const error = await errorPromise

    expect(error).toMatchObject({ statusCode: 500, retryable: false })
    expect(Object.prototype.hasOwnProperty.call(error, 'code')).toBe(false)
    expect(error.message).not.toContain('secret')
    expect(error.message).not.toContain('private.example')
    expect(error.cause).toBeUndefined()
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps an exhausted BullMQ BROWSER_TIMEOUT to a non-retryable HTTP 504', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('BROWSER_TIMEOUT'))
    const error = await errorPromise

    expect(error).toMatchObject({
        code: 'BROWSER_TIMEOUT',
        statusCode: 504,
        retryable: false,
    })
    expect(error.message).toBe('The browser operation timed out')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps an exhausted BullMQ BROWSER_NOT_READY to a retryable HTTP 503', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('Browser is not ready'))
    const error = await errorPromise

    expect(error).toMatchObject({
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
    })
    expect(error.message).toBe('The browser is temporarily unavailable')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps a Worker deadline failure before the local deadline to retryable HTTP 504', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    expect(fixture.queue.add).toHaveBeenCalledWith(
        'browser-job',
        expect.objectContaining({ deadlineAt: 176000 }),
        expect.any(Object),
    )
    expect(fixture.clock.now()).toBe(1000)

    fixture.waiting.reject(new Error('Request deadline exceeded'))
    const error = await errorPromise

    expect(error).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(error.message).toBe('The request deadline was exceeded')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('maps an exhausted result-persistence Redis failure to a retryable HTTP 503', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('REDIS_UNAVAILABLE'))
    const error = await errorPromise

    expect(error).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(error.message).toBe('The distributed queue is temporarily unavailable')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('lets the absolute deadline win over a result-persistence Redis failure', async () => {
    const fixture = makeFixture()
    fixture.job.getState.mockResolvedValue('active')
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises(20)
    expect(fixture.job.waitUntilFinished).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(175000)
    const outcome = await submitted.completion
    fixture.waiting.reject(new Error('REDIS_UNAVAILABLE'))
    await flushPromises()

    expect(outcome.value).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: true,
    })
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps a near-miss result-persistence reason as a sanitized HTTP 500', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('REDIS_UNAVAILABLE upstream'))
    const error = await errorPromise

    expect(error).toMatchObject({ statusCode: 500, retryable: false })
    expect(Object.hasOwn(error, 'code')).toBe(false)
    expect(error.message).toBe('The request could not be completed')
    expect(error.message).not.toContain('upstream')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps a near-miss Worker deadline reason as a sanitized HTTP 500', async () => {
    const fixture = makeFixture()
    const errorPromise = capturedError(fixture.submit({ mode: 'source' }))
    await flushPromises()

    fixture.waiting.reject(new Error('Request deadline exceeded upstream'))
    const error = await errorPromise

    expect(error).toMatchObject({ statusCode: 500, retryable: false })
    expect(Object.hasOwn(error, 'code')).toBe(false)
    expect(error.message).toBe('The request could not be completed')
    expect(error.message).not.toContain('upstream')
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('returns RESULT_UNAVAILABLE instead of null after BullMQ completion metadata', async () => {
    const fixture = makeFixture({
        resultStore: { take: jest.fn().mockResolvedValue(null) },
    })
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })

    const error = await capturedError(fixture.submit({ mode: 'source' }))

    expect(error).toMatchObject({
        code: 'RESULT_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(fixture.resultStore.take).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('maps result-store failures without exposing Redis details', async () => {
    const fixture = makeFixture({
        resultStore: {
            take: jest.fn().mockRejectedValue(
                new Error('GETDEL redis://user:secret@redis.internal:6379/5'),
            ),
        },
    })
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })

    const error = await capturedError(fixture.submit({ mode: 'source' }))

    expect(error).toMatchObject({ code: 'RESULT_UNAVAILABLE', statusCode: 503, retryable: true })
    expect(error.message).not.toContain('secret')
    expect(error.cause).toBeUndefined()
})

test('strips legacy request-only credentials without mutating browser task data', async () => {
    const fixture = makeFixture()
    fixture.waiting.resolve({ resultKey: 'cfcs:result:request-1' })
    const data = {
        mode: 'turnstile-min',
        url: 'https://example.com',
        siteKey: 'site-key',
        proxy: { host: 'proxy.internal' },
        action: 'login',
        clientKey: 'legacy-client-secret',
        authToken: 'legacy-auth-secret',
    }

    await fixture.submit(data)

    expect(fixture.codec.encodePayload).toHaveBeenCalledWith({
        mode: 'turnstile-min',
        url: 'https://example.com',
        siteKey: 'site-key',
        proxy: { host: 'proxy.internal' },
        action: 'login',
    })
    expect(data).toMatchObject({
        clientKey: 'legacy-client-secret',
        authToken: 'legacy-auth-secret',
    })
})

test('cleans the abort listener and lets only the queue timeout win a race', async () => {
    const controller = new AbortController()
    const addListener = jest.spyOn(controller.signal, 'addEventListener')
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const removal = deferred()
    const fixture = makeFixture()
    fixture.job.remove.mockImplementation(() => removal.promise)
    const submitted = track(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal, requestId: 'request-1' },
    ))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    const outcome = await submitted.completion
    controller.abort()
    removal.reject(new Error('late remove rejection'))
    fixture.waiting.reject(new Error('late wait rejection'))
    await flushPromises()

    expect(outcome.value).toMatchObject({ code: 'QUEUE_TIMEOUT', statusCode: 429 })
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.redis.set).toHaveBeenCalledWith(
        'cfcs:cancel:request-1',
        '1',
        'EX',
        175,
    )
    expect(fixture.resultStore.take).not.toHaveBeenCalled()
    expect(addListener).toHaveBeenCalledTimes(1)
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0][1])
    expect(jest.getTimerCount()).toBe(0)
})

test('the absolute deadline bounds a stalled queue-state lookup and observes late cleanup', async () => {
    const stateLookup = deferred()
    const fixture = makeFixture()
    fixture.job.getState.mockImplementation(() => stateLookup.promise)
    const submitted = track(fixture.submit({ mode: 'source' }))
    await flushPromises()

    await jest.advanceTimersByTimeAsync(110000)
    expect(fixture.job.getState).toHaveBeenCalledTimes(1)
    expect(submitted.state.settled).toBe(false)

    await jest.advanceTimersByTimeAsync(65000)
    const outcome = await submitted.completion
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    expect(jest.getTimerCount()).toBe(0)

    stateLookup.resolve('active')
    await flushPromises()
    // Queue-wait inspection must not block the independent deadline cleanup lookup.
    expect(fixture.job.getState).toHaveBeenCalledTimes(2)
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    expect(fixture.job.remove).not.toHaveBeenCalled()
})

test('abort bounds a stalled add and cleans a job that appears later', async () => {
    const controller = new AbortController()
    const adding = deferred()
    const fixture = makeFixture({
        queue: {
            getWaitingCount: jest.fn().mockResolvedValue(0),
            add: jest.fn(() => adding.promise),
        },
    })
    fixture.job.getState.mockResolvedValue('waiting')
    const submitted = track(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal, requestId: 'request-1' },
    ))
    await flushPromises()
    expect(fixture.queue.add).toHaveBeenCalledTimes(1)

    controller.abort()
    const outcome = await submitted.completion
    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(jest.getTimerCount()).toBe(0)

    adding.resolve(fixture.job)
    await flushPromises()
    expect(fixture.job.remove).toHaveBeenCalledTimes(1)
})

test('observes a late cancellation write rejection after returning the primary abort', async () => {
    const controller = new AbortController()
    const cancellationWrite = deferred()
    const fixture = makeFixture({
        redis: { set: jest.fn(() => cancellationWrite.promise) },
    })
    fixture.job.getState.mockResolvedValue('active')
    const submitted = track(fixture.submit(
        { mode: 'source' },
        { signal: controller.signal, requestId: 'request-1' },
    ))
    await flushPromises()

    controller.abort()
    const outcome = await submitted.completion
    await flushPromises()

    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 })
    expect(fixture.redis.set).toHaveBeenCalledTimes(1)
    cancellationWrite.reject(new Error('redis://user:secret@redis.internal'))
    await flushPromises()
    expect(jest.getTimerCount()).toBe(0)
})
