const { createBoundedJobRunner } = require('../src/module/boundedJobRunner')

test('honors the caller deadline while a job waits for admission', async () => {
    jest.useFakeTimers()
    const operation = new Promise(() => {})
    const execute = jest.fn(() => operation)
    const runner = createBoundedJobRunner({ execute, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 1000 })
    const activeController = new AbortController()
    const active = runner.submit({ id: 1 }, { signal: activeController.signal }).catch(() => {})
    const waiting = runner.submit({ id: 2 }, { requestTimeoutMs: 25 })
    const assertion = expect(waiting).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT', statusCode: 504 })
    await jest.advanceTimersByTimeAsync(25)
    await assertion
    expect(execute).toHaveBeenCalledTimes(1)
    activeController.abort()
    await active
    jest.useRealTimers()
})

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

test('runs VM jobs concurrently up to the configured limit and drains FIFO', async () => {
    const operations = [deferred(), deferred(), deferred()]
    const execute = jest.fn((_data, _lifecycle) => operations[execute.mock.calls.length - 1].promise)
    const runner = createBoundedJobRunner({
        execute, concurrency: 2, maxWaiting: 2, requestTimeoutMs: 1000,
    })

    const first = runner.submit({ id: 1 })
    const second = runner.submit({ id: 2 })
    const third = runner.submit({ id: 3 })
    await Promise.resolve()
    expect(execute.mock.calls.map(call => call[0].id)).toEqual([1, 2])

    operations[0].resolve('first')
    await first
    await Promise.resolve()
    expect(execute.mock.calls.map(call => call[0].id)).toEqual([1, 2, 3])

    operations[1].resolve('second')
    operations[2].resolve('third')
    await expect(Promise.all([second, third])).resolves.toEqual(['second', 'third'])
})

test('rejects overflow before starting another VM process', async () => {
    const operation = deferred()
    const execute = jest.fn(() => operation.promise)
    const runner = createBoundedJobRunner({
        execute, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 1000,
    })

    const first = runner.submit({ id: 1 })
    const second = runner.submit({ id: 2 })
    await expect(runner.submit({ id: 3 })).rejects.toMatchObject({
        code: 'QUEUE_FULL', statusCode: 429, retryable: true,
    })

    operation.resolve('done')
    await first
    await second
})

test('aborts a queued VM job without consuming a worker slot', async () => {
    const firstOperation = deferred()
    const execute = jest.fn(() => firstOperation.promise)
    const runner = createBoundedJobRunner({
        execute, concurrency: 1, maxWaiting: 2, requestTimeoutMs: 1000,
    })
    const first = runner.submit({ id: 1 })
    const controller = new AbortController()
    const queued = runner.submit({ id: 2 }, { signal: controller.signal })

    controller.abort()
    await expect(queued).rejects.toMatchObject({
        code: 'REQUEST_ABORTED', statusCode: 499, retryable: false,
    })
    const replacement = runner.submit({ id: 3 })
    expect(execute).toHaveBeenCalledTimes(1)

    firstOperation.resolve('done')
    await first
    await replacement
    expect(execute).toHaveBeenCalledTimes(2)
})

test('bounds queue plus execution time with one request deadline', async () => {
    jest.useFakeTimers()
    const execute = jest.fn(() => new Promise(() => {}))
    const runner = createBoundedJobRunner({
        execute, concurrency: 1, maxWaiting: 1, requestTimeoutMs: 25,
    })
    const result = runner.submit({ id: 1 })
    const assertion = expect(result).rejects.toMatchObject({
        code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: true,
    })
    await jest.advanceTimersByTimeAsync(25)

    await assertion
    expect(execute.mock.calls[0][1].signal.aborted).toBe(true)
    jest.useRealTimers()
})

test('retains an active slot until aborted execution settles', async () => {
    const firstOperation = deferred()
    const execute = jest.fn(data => data.id === 1 ? firstOperation.promise : 'second')
    const runner = createBoundedJobRunner({
        execute, concurrency: 1, maxWaiting: 2, requestTimeoutMs: 1000,
    })
    const controller = new AbortController()
    const first = runner.submit({ id: 1 }, { signal: controller.signal })
    const second = runner.submit({ id: 2 })

    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
    expect(execute).toHaveBeenCalledTimes(1)

    firstOperation.reject(new Error('child closed'))
    await expect(second).resolves.toBe('second')
    expect(execute).toHaveBeenCalledTimes(2)
})
