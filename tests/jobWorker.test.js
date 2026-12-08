const { UnrecoverableError } = require('bullmq')
const { createJobProcessor } = require('../src/queue/jobWorker')
const { createResultStore } = require('../src/queue/resultStore')

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

function makeJob(overrides = {}) {
    return {
        id: 'job-1',
        data: {
            version: 1,
            payload: { encrypted: 'payload' },
            createdAt: 900,
            deadlineAt: 2000,
            requestId: 'request-1',
            ...overrides,
        },
    }
}

function makeFixture(overrides = {}) {
    const codec = overrides.codec || {
        decodePayload: jest.fn().mockResolvedValue({ mode: 'source', url: 'https://example.com' }),
    }
    const executor = overrides.executor || {
        execute: jest.fn().mockResolvedValue({ source: '<html>', code: 200 }),
    }
    const resultStore = overrides.resultStore || {
        put: jest.fn().mockResolvedValue({ resultKey: 'cfcs:result:job-1' }),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const redis = overrides.redis || { get: jest.fn().mockResolvedValue(null) }
    const clock = overrides.clock || { now: jest.fn(() => 1000) }
    const metrics = overrides.metrics || {
        startWorkerJob: jest.fn(() => jest.fn()),
        jobStarted: jest.fn(),
    }
    const logger = overrides.logger || { info: jest.fn(), error: jest.fn() }
    const processor = createJobProcessor({
        codec,
        executor,
        resultStore,
        redis,
        prefix: 'cfcs',
        clock,
        cancelPollMs: 25,
        browserTimeoutMs: overrides.browserTimeoutMs,
        browserCleanupTimeoutMs: overrides.browserCleanupTimeoutMs,
        backoffMs: overrides.backoffMs,
        metrics,
        logger,
    })
    return { codec, executor, resultStore, redis, clock, metrics, logger, processor }
}

async function settleProcessorStart() {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
}

async function settleUntil(predicate, attempts = 20) {
    for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) {
        await Promise.resolve()
    }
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

afterEach(() => {
    jest.useRealTimers()
})

test.each([
    [30000, false],
    [71000, true],
])('admits a retry only when execution, cleanup and backoff fit in %i ms', async (remainingMs, allowed) => {
    const failure = Object.assign(new Error('BROWSER_TIMEOUT'), {
        code: 'BROWSER_TIMEOUT', statusCode: 504, retryable: true,
    })
    const metrics = { retryBudget: jest.fn(), jobFailed: jest.fn() }
    const fixture = makeFixture({ browserTimeoutMs: 60000, browserCleanupTimeoutMs: 10000,
        backoffMs: 10, metrics, clock: { now: () => 150000 - remainingMs },
        executor: { execute: jest.fn().mockRejectedValue(failure) } })
    const job = { ...makeJob({ deadlineAt: 150000 }), opts: {
        attempts: 2, backoff: { type: 'exponential', delay: 1000 },
    } }
    const result = await fixture.processor(job).catch(error => error)
    expect(result).toBeInstanceOf(allowed ? Error : UnrecoverableError)
    expect(result.code).toBe(allowed ? 'BROWSER_TIMEOUT' : 'RETRY_BUDGET_EXHAUSTED')
    expect(metrics.retryBudget).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'after_failure', decision: allowed ? 'allowed' : 'rejected',
        remainingBudgetMs: remainingMs, requiredBudgetMs: 71000,
    }))
    expect(metrics.jobFailed).toHaveBeenCalledWith({ mode: 'source', attempt: 1, errorCode: 'BROWSER_TIMEOUT' })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
})

test.each([[69999, false], [70000, true]])('rechecks %i ms remaining after a retry waits in the queue', async (remainingMs, allowed) => {
    const metrics = { retryBudget: jest.fn() }
    const fixture = makeFixture({ browserTimeoutMs: 60000, browserCleanupTimeoutMs: 10000,
        metrics, clock: { now: () => 150000 - remainingMs } })
    const job = { ...makeJob({ deadlineAt: 150000 }), attemptsMade: 1 }
    if (allowed) {
        await expect(fixture.processor(job)).resolves.toEqual({ resultKey: 'cfcs:result:job-1' })
    } else {
        await expect(fixture.processor(job)).rejects.toMatchObject({
            code: 'RETRY_BUDGET_EXHAUSTED', retryable: false,
        })
        expect(fixture.executor.execute).not.toHaveBeenCalled()
        expect(fixture.resultStore.put).not.toHaveBeenCalled()
    }
    expect(metrics.retryBudget).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'before_execution', decision: allowed ? 'allowed' : 'rejected',
        requiredBudgetMs: 70000,
    }))
})

test('decodes, executes with an AbortSignal, stores the result, and returns only result metadata', async () => {
    const fixture = makeFixture()

    await expect(fixture.processor(makeJob())).resolves.toEqual({
        resultKey: 'cfcs:result:job-1',
    })

    expect(fixture.codec.decodePayload).toHaveBeenCalledWith({ encrypted: 'payload' })
    expect(fixture.executor.execute).toHaveBeenCalledWith(
        { mode: 'source', url: 'https://example.com' },
        { signal: expect.any(AbortSignal), requestId: 'request-1', jobId: 'job-1', attempt: 1 },
    )
    expect(fixture.resultStore.put).toHaveBeenCalledWith(
        'job-1',
        { source: '<html>', code: 200 },
    )
    expect(fixture.redis.get).toHaveBeenCalledWith('cfcs:cancel:job-1')
})

test('records queue wait, completion, and safe distributed trace fields exactly once', async () => {
    const finishWorker = jest.fn()
    const metrics = {
        startWorkerJob: jest.fn(() => finishWorker),
        jobStarted: jest.fn(),
    }
    const logger = { info: jest.fn(), error: jest.fn() }
    const fixture = makeFixture({ metrics, logger })

    await fixture.processor({ ...makeJob(), attemptsMade: 1 })

    expect(metrics.startWorkerJob).toHaveBeenCalledTimes(1)
    expect(metrics.jobStarted).toHaveBeenCalledWith({
        mode: 'source',
        attempt: 2,
        queueWaitMs: 100,
    })
    expect(finishWorker).toHaveBeenCalledTimes(1)
    expect(finishWorker).toHaveBeenCalledWith({
        mode: 'source',
        attempt: 2,
        outcome: 'success',
        executionMs: 0,
    })
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'worker_job_completed',
        requestId: 'request-1',
        jobId: 'job-1',
        mode: 'source',
        attempt: 2,
        queueWaitMs: 100,
        executionMs: 0,
        outcome: 'success',
    }))
    const logged = JSON.stringify(logger.info.mock.calls)
    expect(logged).not.toContain('<html>')
    expect(logged).not.toContain('https://example.com')
})

test('ignores worker observability failures without changing job completion', async () => {
    const fixture = makeFixture({
        metrics: {
            startWorkerJob: () => () => { throw new Error('finish failed') },
            jobStarted: () => { throw new Error('start failed') },
        },
        logger: { info: () => { throw new Error('logger failed') } },
    })

    await expect(fixture.processor(makeJob())).resolves.toEqual({
        resultKey: 'cfcs:result:job-1',
    })
})

test.each([
    ['missing', undefined],
    ['null', null],
    ['text', '2000'],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['equal to now', 1000],
    ['already expired', 999],
])('rejects %s deadline before decoding or executing', async (_label, deadlineAt) => {
    const fixture = makeFixture()
    const error = await fixture.processor(makeJob({ deadlineAt })).catch(caught => caught)

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: false,
    })
    expect(fixture.codec.decodePayload).not.toHaveBeenCalled()
    expect(fixture.executor.execute).not.toHaveBeenCalled()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
})

test.each([
    ['expired', 999],
    ['malformed', '2000'],
])('finalizes an immediately %s deadline as one safe failed job', async (_label, deadlineAt) => {
    const finishWorker = jest.fn()
    const metrics = { startWorkerJob: jest.fn(() => finishWorker) }
    const logger = { info: jest.fn(), error: jest.fn() }
    const fixture = makeFixture({ metrics, logger })
    const job = { ...makeJob({ deadlineAt }), attemptsMade: 2 }

    const error = await fixture.processor(job).catch(caught => caught)

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
        retryable: false,
    })
    expect(metrics.startWorkerJob).toHaveBeenCalledTimes(1)
    expect(finishWorker).toHaveBeenCalledTimes(1)
    expect(finishWorker).toHaveBeenCalledWith({
        mode: 'unknown',
        attempt: 3,
        outcome: 'failure',
        executionMs: undefined,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
        event: 'worker_job_failed',
        requestId: 'request-1',
        jobId: 'job-1',
        mode: 'unknown',
        attempt: 3,
        outcome: 'failure',
        errorCode: 'REQUEST_TIMEOUT',
    }))
    expect(fixture.codec.decodePayload).not.toHaveBeenCalled()
    expect(fixture.executor.execute).not.toHaveBeenCalled()
})

test('preserves an expired deadline error when its observability hooks throw', async () => {
    const fixture = makeFixture({
        metrics: {
            startWorkerJob: () => () => { throw new Error('finish failed') },
        },
        logger: { error: () => { throw new Error('logger failed') } },
    })

    const error = await fixture.processor(makeJob({ deadlineAt: 999 })).catch(caught => caught)

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    expect(fixture.codec.decodePayload).not.toHaveBeenCalled()
    expect(fixture.executor.execute).not.toHaveBeenCalled()
})

test('bounds a stalled payload decode by the absolute deadline and observes its late rejection', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const decoding = deferred()
    const fixture = makeFixture({
        codec: { decodePayload: jest.fn(() => decoding.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleProcessorStart()

    await jest.advanceTimersByTimeAsync(100)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    decoding.reject(Object.assign(new Error('ciphertext contained token=secret'), {
        sensitive: 'secret',
    }))
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(settledAtDeadline).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toBeInstanceOf(UnrecoverableError)
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(fixture.executor.execute).not.toHaveBeenCalled()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('bounds a stalled initial cancellation read before starting the executor', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const cancellationLookup = deferred()
    const fixture = makeFixture({
        redis: { get: jest.fn(() => cancellationLookup.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleProcessorStart()

    await jest.advanceTimersByTimeAsync(100)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    cancellationLookup.resolve(null)
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(settledAtDeadline).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(fixture.executor.execute).not.toHaveBeenCalled()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('races a non-cooperative executor against the same absolute deadline', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const fixture = makeFixture({
        executor: { execute: jest.fn(() => execution.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleProcessorStart()

    await jest.advanceTimersByTimeAsync(100)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    execution.resolve({ source: '<late>', code: 200 })
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(settledAtDeadline).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('does not wait past the deadline for a scheduled cancellation read', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const cancellationLookup = deferred()
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockImplementationOnce(() => cancellationLookup.promise)
            .mockResolvedValue(null),
    }
    const fixture = makeFixture({
        redis,
        executor: { execute: jest.fn(() => execution.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleUntil(() => fixture.executor.execute.mock.calls.length === 1)
    jest.advanceTimersByTime(25)
    await settleUntil(() => redis.get.mock.calls.length === 2)

    execution.resolve({ source: '<html>', code: 200 })
    await settleProcessorStart()
    await jest.advanceTimersByTimeAsync(75)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    cancellationLookup.resolve(null)
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(settledAtDeadline).toBe(true)
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test.each([
    ['Error', Object.assign(new Error('decrypt failed for token=secret'), {
        sensitive: { token: 'secret' },
    })],
    ['object', { message: 'secret payload', sensitive: 'secret' }],
])('classifies a deterministic invalid encrypted payload from an %s safely', async (_label, decodeFailure) => {
    const fixture = makeFixture({
        codec: { decodePayload: jest.fn().mockRejectedValue(decodeFailure) },
    })

    const error = await fixture.processor(makeJob()).catch(caught => caught)

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'INVALID_JOB_PAYLOAD', statusCode: 400, retryable: false })
    expect(error.message).not.toContain('secret')
    expect(error.cause).toBeUndefined()
    expect(error.sensitive).toBeUndefined()
    expect(fixture.executor.execute).not.toHaveBeenCalled()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
})

test('the absolute deadline aborts execution and clears all timers', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    let executionSignal
    const executor = {
        execute: jest.fn((_data, { signal }) => {
            executionSignal = signal
            return new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('executor observed abort')), { once: true })
            })
        }),
    }
    const fixture = makeFixture({ executor, clock: { now: () => Date.now() } })
    const processing = fixture.processor(makeJob({ deadlineAt: 1100 }))
        .catch(caught => caught)
    await settleUntil(() => executor.execute.mock.calls.length === 1)

    expect(executionSignal).toBeInstanceOf(AbortSignal)
    expect(executionSignal.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(100)

    const error = await processing
    expect(executionSignal.aborted).toBe(true)
    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('polls the namespaced cancellation key and aborts the executor signal', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    let executionSignal
    const executor = {
        execute: jest.fn((_data, { signal }) => {
            executionSignal = signal
            return new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('executor observed abort')), { once: true })
            })
        }),
    }
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('cancelled'),
    }
    const fixture = makeFixture({ executor, redis, clock: { now: () => Date.now() } })
    const processing = fixture.processor(makeJob({ deadlineAt: 2000 }))
        .catch(caught => caught)
    await settleUntil(() => executor.execute.mock.calls.length === 1)

    expect(executionSignal.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(25)

    const error = await processing
    expect(redis.get).toHaveBeenNthCalledWith(1, 'cfcs:cancel:job-1')
    expect(redis.get).toHaveBeenNthCalledWith(2, 'cfcs:cancel:job-1')
    expect(executionSignal.aborted).toBe(true)
    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test.each([
    ['deadline', ({ processing }) => jest.advanceTimersByTimeAsync(100)],
    ['cancellation', ({ redis }) => {
        redis.get.mockResolvedValueOnce('cancelled')
        return jest.advanceTimersByTimeAsync(25)
    }],
])('does not store a result when %s wins before executor completion', async (_label, trigger) => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const executor = { execute: jest.fn(() => execution.promise) }
    const redis = { get: jest.fn().mockResolvedValue(null) }
    const fixture = makeFixture({ executor, redis, clock: { now: () => Date.now() } })
    const job = makeJob({ deadlineAt: _label === 'deadline' ? 1100 : 2000 })
    const processing = fixture.processor(job).catch(caught => caught)
    await settleProcessorStart()

    await trigger({ processing, redis })
    execution.resolve({ source: '<html>', code: 200 })
    const error = await processing

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error.code).toBe(_label === 'deadline' ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED')
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('honors a truthy in-flight cancellation result while stopping the poller', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const cancellationLookup = deferred()
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockImplementationOnce(() => cancellationLookup.promise)
            .mockResolvedValueOnce(null),
    }
    const fixture = makeFixture({
        redis,
        executor: { execute: jest.fn(() => execution.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = fixture.processor(makeJob({ deadlineAt: 2000 }))
        .catch(caught => caught)
    await settleUntil(() => fixture.executor.execute.mock.calls.length === 1)

    jest.advanceTimersByTime(25)
    await settleProcessorStart()
    expect(redis.get).toHaveBeenCalledTimes(2)

    execution.resolve({ source: '<html>', code: 200 })
    await settleProcessorStart()
    cancellationLookup.resolve('cancelled')

    await settleProcessorStart()
    await settleProcessorStart()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()

    const error = await processing
    expect(redis.get).toHaveBeenCalledTimes(2)
    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('checks cancellation after execution and before starting result persistence', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('cancelled'),
    }
    const resultStore = {
        put: jest.fn().mockResolvedValue({ resultKey: 'cfcs:result:job-1' }),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const fixture = makeFixture({
        redis,
        resultStore,
        executor: { execute: jest.fn(() => execution.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = fixture.processor(makeJob({ deadlineAt: 2000 }))
        .catch(caught => caught)
    await settleUntil(() => fixture.executor.execute.mock.calls.length === 1)

    execution.resolve({ source: '<html>', code: 200 })
    const error = await processing

    expect(redis.get).toHaveBeenCalledTimes(2)
    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(resultStore.put).not.toHaveBeenCalled()
    expect(resultStore.remove).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('rejects promptly and removes a result when the deadline wins during persistence', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const persistence = deferred()
    const resultStore = {
        put: jest.fn(() => persistence.promise),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const fixture = makeFixture({ resultStore, clock: { now: () => Date.now() } })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleUntil(() => resultStore.put.mock.calls.length === 1)

    await jest.advanceTimersByTimeAsync(100)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    persistence.resolve({ resultKey: 'cfcs:result:job-1' })
    await settleUntil(() => resultStore.remove.mock.calls.length === 1)
    const outcome = await processing.completion

    expect(settledAtDeadline).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(resultStore.remove).toHaveBeenCalledWith('job-1')
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps cancellation polling active through persistence and removes a late result', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const persistence = deferred()
    const redis = { get: jest.fn().mockResolvedValue(null) }
    const resultStore = {
        put: jest.fn(() => persistence.promise),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const fixture = makeFixture({ redis, resultStore, clock: { now: () => Date.now() } })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 2000 })))
    await settleUntil(() => resultStore.put.mock.calls.length === 1)

    redis.get.mockResolvedValueOnce('cancelled')
    await jest.advanceTimersByTimeAsync(25)
    await settleProcessorStart()
    const settledAtCancellation = processing.state.settled

    persistence.resolve({ resultKey: 'cfcs:result:job-1' })
    await settleUntil(() => resultStore.remove.mock.calls.length === 1)
    const outcome = await processing.completion

    expect(settledAtCancellation).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(resultStore.remove).toHaveBeenCalledWith('job-1')
    expect(jest.getTimerCount()).toBe(0)
})

test('treats an empty cancellation marker after persistence as cancellation and observes removal failure', async () => {
    const removal = deferred()
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(''),
    }
    const resultStore = {
        put: jest.fn().mockResolvedValue({ resultKey: 'cfcs:result:job-1' }),
        remove: jest.fn(() => removal.promise),
    }
    const fixture = makeFixture({ redis, resultStore })
    const processing = track(fixture.processor(makeJob()))
    await settleUntil(() => resultStore.remove.mock.calls.length === 1)
    await settleUntil(() => processing.state.settled)
    const settledWithoutRemoval = processing.state.settled

    if (resultStore.remove.mock.calls.length === 1) {
        removal.reject(new Error('late cleanup failed'))
    } else {
        removal.resolve()
    }
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(settledWithoutRemoval).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499, retryable: false })
    expect(resultStore.put).toHaveBeenCalledWith('job-1', { source: '<html>', code: 200 })
    expect(resultStore.remove).toHaveBeenCalledWith('job-1')
})

test('bounds a stalled final cancellation read and removes the persisted result at deadline', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const finalCancellationLookup = deferred()
    const redis = {
        get: jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockImplementationOnce(() => finalCancellationLookup.promise),
    }
    const resultStore = {
        put: jest.fn().mockResolvedValue({ resultKey: 'cfcs:result:job-1' }),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const fixture = makeFixture({ redis, resultStore, clock: { now: () => Date.now() } })
    const processing = track(fixture.processor(makeJob({ deadlineAt: 1100 })))
    await settleUntil(() => redis.get.mock.calls.length === 3)
    const storedBeforeDeadline = resultStore.put.mock.calls.length === 1

    await jest.advanceTimersByTimeAsync(100)
    await settleProcessorStart()
    const settledAtDeadline = processing.state.settled

    finalCancellationLookup.resolve(null)
    await settleProcessorStart()
    const outcome = await processing.completion

    expect(storedBeforeDeadline).toBe(true)
    expect(settledAtDeadline).toBe(true)
    expect(outcome.status).toBe('rejected')
    expect(outcome.value).toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: false })
    expect(resultStore.remove).toHaveBeenCalledWith('job-1')
    expect(jest.getTimerCount()).toBe(0)
})

test('maps classified non-retryable failures to a real BullMQ UnrecoverableError', async () => {
    const original = Object.assign(new Error('safe public message'), {
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
        sensitive: { token: 'must-not-be-copied' },
    })
    const fixture = makeFixture({
        executor: { execute: jest.fn().mockRejectedValue(original) },
    })

    const error = await fixture.processor(makeJob()).catch(caught => caught)

    expect(error).toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
    })
    expect(error).not.toBe(original)
    expect(error.cause).toBeUndefined()
    expect(error.sensitive).toBeUndefined()
    expect(Object.keys(error)).not.toContain('code')
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
})

test('keeps retryable failures as the original error', async () => {
    jest.useFakeTimers()
    const original = Object.assign(new Error('browser unavailable'), {
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
    })
    const fixture = makeFixture({
        executor: { execute: jest.fn().mockRejectedValue(original) },
    })

    await expect(fixture.processor(makeJob())).rejects.toBe(original)
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('keeps a Redis result-persistence failure safe and retryable for BullMQ', async () => {
    jest.useFakeTimers()
    const redisFailure = new Error(
        'SET redis://user:secret@redis.internal:6379/5 failed',
    )
    const resultStore = createResultStore({
        redis: {
            set: jest.fn().mockRejectedValue(redisFailure),
            del: jest.fn().mockResolvedValue(0),
        },
        codec: {
            encodeResult: jest.fn().mockResolvedValue({ version: 1, data: 'encrypted' }),
        },
        prefix: 'cfcs',
        ttlSeconds: 60,
    })
    const fixture = makeFixture({ resultStore })

    const error = await fixture.processor(makeJob()).catch(caught => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(UnrecoverableError)
    expect(error).toMatchObject({
        message: 'REDIS_UNAVAILABLE',
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(error).not.toBe(redisFailure)
    expect(error.cause).toBeUndefined()
    expect(JSON.stringify(fixture.logger.error.mock.calls)).not.toContain('secret')
    expect(jest.getTimerCount()).toBe(0)
})

test('observes transient cancellation lookup failures and continues processing', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(1000)
    const execution = deferred()
    const redis = {
        get: jest.fn()
            .mockRejectedValueOnce(new Error('initial Redis read failed'))
            .mockRejectedValueOnce(new Error('poll Redis read failed'))
            .mockRejectedValueOnce(new Error('pre-persistence Redis read failed'))
            .mockRejectedValueOnce(new Error('final Redis read failed')),
    }
    const fixture = makeFixture({
        redis,
        executor: { execute: jest.fn(() => execution.promise) },
        clock: { now: () => Date.now() },
    })
    const processing = fixture.processor(makeJob({ deadlineAt: 2000 }))
    await settleUntil(() => fixture.executor.execute.mock.calls.length === 1)

    await jest.advanceTimersByTimeAsync(25)
    execution.resolve({ source: '<html>', code: 200 })

    await expect(processing).resolves.toEqual({ resultKey: 'cfcs:result:job-1' })
    expect(redis.get).toHaveBeenCalledTimes(4)
    expect(fixture.resultStore.put).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test.each([
    ['decode', () => ({
        codec: { decodePayload: jest.fn().mockRejectedValue(new Error('decode failed')) },
    })],
    ['execute', () => ({
        executor: { execute: jest.fn().mockRejectedValue(new Error('execute failed')) },
    })],
    ['store', () => ({
        resultStore: { put: jest.fn().mockRejectedValue(new Error('store failed')) },
    })],
])('clears timers when %s fails', async (_label, buildOverrides) => {
    jest.useFakeTimers()
    const fixture = makeFixture(buildOverrides())

    await expect(fixture.processor(makeJob())).rejects.toBeInstanceOf(Error)
    expect(jest.getTimerCount()).toBe(0)
})


test('lock ownership loss aborts the executor and prevents publishing its late result', async () => {
    const execution = deferred()
    const fixture = makeFixture({ executor: { execute: jest.fn(() => execution.promise) } })
    const controller = new AbortController()
    const pending = fixture.processor(makeJob(), { signal: controller.signal })
    const completion = track(pending)
    await settleUntil(() => fixture.executor.execute.mock.calls.length === 1)
    const reason = new Error('Browser job lock was lost')
    controller.abort(reason)
    expect(await completion.completion).toMatchObject({ status: 'rejected', value: reason })
    expect(fixture.executor.execute.mock.calls[0][1].signal.aborted).toBe(true)
    execution.resolve({ code: 200 })
    await settleProcessorStart()
    expect(fixture.resultStore.put).not.toHaveBeenCalled()
})
