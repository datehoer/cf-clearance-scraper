const { EventEmitter } = require('events')

jest.mock('../src/module/browserDiagnostics', () => ({
    logBrowserLaunchStart: jest.fn(),
    logBrowserLaunchSuccess: jest.fn(),
    logBrowserLaunchFailure: jest.fn(),
    logBrowserDisconnected: jest.fn(),
}))

const {
    logBrowserLaunchStart,
    logBrowserLaunchSuccess,
    logBrowserLaunchFailure,
    logBrowserDisconnected,
} = require('../src/module/browserDiagnostics')
const { createBrowserManager } = require('../src/module/browserManager')

function fakeBrowser() {
    const browser = new EventEmitter()
    browser.close = jest.fn().mockResolvedValue()
    return browser
}

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })

    return { promise, resolve, reject }
}

function flushPromises() {
    return new Promise(setImmediate)
}

function settle(promise) {
    return promise.then(
        value => ({ status: 'fulfilled', value }),
        reason => ({ status: 'rejected', reason }),
    )
}

beforeEach(() => {
    jest.clearAllMocks()
})

test('becomes ready after connect', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    await manager.start()

    expect(manager.isReady()).toBe(true)
    expect(manager.getBrowser()).toBe(browser)
})

test('reconnects after disconnect', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const connect = jest.fn()
        .mockResolvedValueOnce({ browser: first })
        .mockResolvedValueOnce({ browser: second })
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })
    await manager.start()

    first.emit('disconnected')
    await flushPromises()

    expect(connect).toHaveBeenCalledTimes(2)
    expect(manager.getBrowser()).toBe(second)
})

test('publishes readiness transitions after its browser state changes', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const reconnectDelay = deferred()
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second }),
        retryDelayMs: 1,
        sleep: jest.fn().mockReturnValue(reconnectDelay.promise),
    })
    const transitions = []
    const unsubscribe = manager.onReadyChange(ready => {
        transitions.push({ ready, observedReady: manager.isReady() })
    })

    await manager.start()
    first.emit('disconnected')
    await flushPromises()
    reconnectDelay.resolve()
    await flushPromises()

    expect(transitions).toEqual([
        { ready: true, observedReady: true },
        { ready: false, observedReady: false },
        { ready: true, observedReady: true },
    ])

    unsubscribe()
    unsubscribe()
    await manager.close()
    expect(transitions).toHaveLength(3)
})

test('isolates throwing readiness listeners from browser lifecycle operations', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const reconnectDelay = deferred()
    const listener = jest.fn(() => {
        throw new Error('listener failed')
    })
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second }),
        retryDelayMs: 1,
        sleep: jest.fn().mockReturnValue(reconnectDelay.promise),
    })

    manager.onReadyChange(listener)

    await expect(manager.start()).resolves.toBe(first)
    first.emit('disconnected')
    await flushPromises()
    reconnectDelay.resolve()
    await flushPromises()

    expect(manager.getBrowser()).toBe(second)
    await expect(manager.close()).resolves.toBeUndefined()
    expect(listener.mock.calls).toEqual([[true], [false], [true], [false]])
})

test('requires readiness listeners to be functions', () => {
    const manager = createBrowserManager({ connect: jest.fn() })

    expect(() => manager.onReadyChange()).toThrow(new TypeError(
        'Browser readiness listener must be a function',
    ))
})

test('publishes the terminal close promise before notifying readiness listeners', async () => {
    const browser = fakeBrowser()
    const physicalClose = deferred()
    browser.close.mockReturnValue(physicalClose.promise)
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
    })
    await manager.start()

    let nestedClose
    let reentered = false
    manager.onReadyChange(ready => {
        if (ready || reentered) return
        reentered = true
        nestedClose = manager.close()
    })

    const outerClose = manager.close()

    expect(nestedClose).toBe(outerClose)
    let closeSettled = false
    outerClose.then(() => {
        closeSettled = true
    })
    await flushPromises()
    expect(closeSettled).toBe(false)

    physicalClose.resolve()
    await expect(outerClose).resolves.toBeUndefined()
    expect(browser.close).toHaveBeenCalledTimes(1)
})

test('ignores default launch success diagnostic failures', async () => {
    const browser = fakeBrowser()
    logBrowserLaunchSuccess.mockImplementationOnce(() => {
        throw new Error('diagnostic failed')
    })
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
    })
    const transitions = []
    const unsubscribe = manager.onReadyChange(ready => transitions.push(ready))

    await expect(manager.start()).resolves.toBe(browser)
    expect(manager.isReady()).toBe(true)
    expect(transitions).toEqual([true])

    unsubscribe()
    await manager.close()
})

test('observes async readiness listener rejections without interrupting later listeners', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
    })
    const laterTransitions = []
    const unsubscribeRejecting = manager.onReadyChange(async () => {
        throw new Error('async listener failed')
    })
    const unsubscribeLater = manager.onReadyChange(ready => laterTransitions.push(ready))

    await expect(manager.start()).resolves.toBe(browser)
    await flushPromises()
    expect(laterTransitions).toEqual([true])

    unsubscribeRejecting()
    unsubscribeLater()
    await manager.close()
})

test('dispatches each readiness listener at most once per transition', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
    })
    let calls = 0
    let unsubscribe = () => {}
    const listener = () => {
        calls += 1
        if (calls !== 1) return

        unsubscribe()
        unsubscribe = manager.onReadyChange(listener)
    }
    unsubscribe = manager.onReadyChange(listener)

    await manager.start()

    expect(calls).toBe(1)
    unsubscribe()
    await manager.close()
})

test('stops a superseded readiness dispatch after a listener closes the manager', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
    })
    const transitions = []
    let nestedClose
    manager.onReadyChange(ready => {
        transitions.push({ listener: 'A', ready, observedReady: manager.isReady() })
        if (ready) nestedClose = manager.close()
    })
    manager.onReadyChange(ready => {
        transitions.push({ listener: 'B', ready, observedReady: manager.isReady() })
    })

    await expect(manager.start()).resolves.toBe(browser)
    await nestedClose

    expect(transitions).toEqual([
        { listener: 'A', ready: true, observedReady: true },
        { listener: 'A', ready: false, observedReady: false },
        { listener: 'B', ready: false, observedReady: false },
    ])
})

test('uses injected safe observability for readiness and reconnect events', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const logger = { info: jest.fn(), error: jest.fn() }
    const metrics = {
        setBrowserReady: jest.fn(),
        browserRestarted: jest.fn(),
    }
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second }),
        launchOptions: { customConfig: { proxy: 'http://user:secret@proxy.test' } },
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
        logger,
        metrics,
    })

    await manager.start()
    first.emit('disconnected')
    await flushPromises()

    expect(metrics.setBrowserReady).toHaveBeenNthCalledWith(1, false)
    expect(metrics.setBrowserReady).toHaveBeenCalledWith(true)
    expect(metrics.browserRestarted).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
        event: 'browser_disconnected',
        outcome: 'failure',
    }))
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret')
    expect(logBrowserLaunchStart).not.toHaveBeenCalled()
    expect(logBrowserLaunchSuccess).not.toHaveBeenCalled()
    expect(logBrowserDisconnected).not.toHaveBeenCalled()

    await manager.close()
    expect(metrics.setBrowserReady).toHaveBeenLastCalledWith(false)
})

test('ignores injected browser observability hook failures', async () => {
    const browser = fakeBrowser()
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
        logger: { info: () => { throw new Error('logger failed') } },
        metrics: { setBrowserReady: () => { throw new Error('metrics failed') } },
    })

    await expect(manager.start()).resolves.toBe(browser)
    expect(manager.isReady()).toBe(true)
    await expect(manager.close()).resolves.toBeUndefined()
})

test('does not reconnect after close', async () => {
    const browser = fakeBrowser()
    const connect = jest.fn().mockResolvedValue({ browser })
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })
    await manager.start()

    await manager.close()
    browser.emit('disconnected')
    await flushPromises()

    expect(connect).toHaveBeenCalledTimes(1)
    expect(browser.close).toHaveBeenCalledTimes(1)
    expect(manager.isReady()).toBe(false)
})

test('deduplicates concurrent start calls', async () => {
    const browser = fakeBrowser()
    const connection = deferred()
    const connect = jest.fn().mockReturnValue(connection.promise)
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    const firstStart = manager.start()
    const secondStart = manager.start()
    connection.resolve({ browser })
    await Promise.all([firstStart, secondStart])

    expect(connect).toHaveBeenCalledTimes(1)
    expect(manager.getBrowser()).toBe(browser)
})

test('retries an initial failure and logs each launch attempt', async () => {
    const browser = fakeBrowser()
    const launchOptions = { headless: 'new' }
    const connect = jest.fn()
        .mockRejectedValueOnce(new Error('initial connect failed'))
        .mockResolvedValueOnce({ browser })
    const sleep = jest.fn().mockResolvedValue()
    const manager = createBrowserManager({
        connect,
        launchOptions,
        retryDelayMs: 25,
        sleep,
    })

    await manager.start()

    expect(connect).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenNthCalledWith(1, launchOptions)
    expect(connect).toHaveBeenNthCalledWith(2, launchOptions)
    expect(sleep).toHaveBeenCalledWith(25)
    expect(logBrowserLaunchStart).toHaveBeenNthCalledWith(1, {
        ...launchOptions,
        attempt: 1,
        retryDelayMs: 25,
    })
    expect(logBrowserLaunchStart).toHaveBeenNthCalledWith(2, {
        ...launchOptions,
        attempt: 2,
        retryDelayMs: 25,
    })
    expect(logBrowserLaunchFailure).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'initial connect failed' }),
        { ...launchOptions, attempt: 1, retryDelayMs: 25 },
    )
    expect(logBrowserLaunchSuccess).toHaveBeenCalledWith(
        { browser },
        { ...launchOptions, attempt: 2, retryDelayMs: 25 },
    )
})

test('throws a typed error when the browser is unavailable', () => {
    const manager = createBrowserManager({
        connect: jest.fn(),
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    expect(() => manager.getBrowser()).toThrow(expect.objectContaining({
        code: 'BROWSER_NOT_READY',
    }))
})

test('reports bounded browser lifecycle snapshots and resets jobs after recycle', async () => {
    const first = fakeBrowser()
    first.contexts = jest.fn(() => [{ pages: () => [{}] }, { pages: () => [] }])
    first.targets = jest.fn(() => [
        { type: () => 'page' },
        { type: () => 'browser' },
        { type: () => 'service_worker' },
    ])
    const second = fakeBrowser()
    second.contexts = jest.fn(() => [{ pages: () => [] }])
    second.targets = jest.fn(() => [{ type: () => 'browser' }])
    const metrics = { browserRecycle: jest.fn(), setBrowserReady: jest.fn() }
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second }),
        metrics,
        logger: { info: jest.fn(), error: jest.fn() },
        recycleMaxJobs: 10,
        recycleHeapUsedBytes: 1000,
        memoryUsage: () => ({ heapUsed: 1 }),
    })

    await manager.start()
    manager.recordJobSettled()
    expect(await manager.snapshot()).toEqual({
        browserReady: true,
        browserContexts: 2,
        browserPages: 1,
        browserTargets: 1,
        browserDisconnectListeners: 1,
        browserGeneration: 1,
        browserJobsSinceRestart: 1,
        browserRecycleInProgress: false,
        browserPendingOperations: 0,
    })

    await manager.recycle('manual')

    expect(first.close).toHaveBeenCalledTimes(1)
    expect(manager.getBrowser()).toBe(second)
    expect(await manager.snapshot()).toMatchObject({
        browserReady: true,
        browserContexts: 1,
        browserPages: 0,
        browserTargets: 0,
        browserDisconnectListeners: 1,
        browserGeneration: 2,
        browserJobsSinceRestart: 0,
        browserRecycleInProgress: false,
    })
    expect(metrics.browserRecycle.mock.calls).toEqual([
        [{ reason: 'manual', outcome: 'started' }],
        [{ reason: 'manual', outcome: 'success' }],
    ])
    await manager.close()
})

test('retires old promises only after the browser has closed, before replacing it', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const pending = deferred()
    const closed = deferred()
    first.close.mockReturnValue(closed.promise)
    const connect = jest.fn()
        .mockResolvedValueOnce({ browser: first })
        .mockResolvedValueOnce({ browser: second })
    const manager = createBrowserManager({ connect, recycleDrainTimeoutMs: 1000 })

    await manager.start()
    manager.requestRecycle('cleanup_timeout', pending.promise)
    const recycling = manager.recycle('cleanup_timeout')
    await flushPromises()

    expect(first.close).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    expect((await manager.snapshot()).browserPendingOperations).toBe(1)

    closed.resolve()
    await recycling

    expect(connect).toHaveBeenCalledTimes(2)
    expect(manager.getBrowser()).toBe(second)
    expect((await manager.snapshot()).browserPendingOperations).toBe(0)
    pending.resolve()
    await manager.close()
})

test('requests terminal recovery instead of replacing a browser whose close hangs', async () => {
    jest.useFakeTimers()
    const first = fakeBrowser()
    first.close.mockReturnValue(new Promise(() => {}))
    const onUnrecoverableRecycle = jest.fn()
    const connect = jest.fn().mockResolvedValue({ browser: first })
    const manager = createBrowserManager({
        connect,
        recycleDrainTimeoutMs: 25,
        onUnrecoverableRecycle,
    })

    try {
        await manager.start()
        const recycling = settle(manager.recycle('manual'))
        await jest.advanceTimersByTimeAsync(25)

        await expect(recycling).resolves.toMatchObject({
            status: 'rejected',
            reason: { code: 'BROWSER_RECYCLE_CLOSE_TIMEOUT' },
        })
        expect(onUnrecoverableRecycle).toHaveBeenCalledWith(
            expect.objectContaining({ code: 'BROWSER_RECYCLE_CLOSE_TIMEOUT' }),
        )
        expect(connect).toHaveBeenCalledTimes(1)
        expect(manager.isReady()).toBe(false)
        await manager.close()
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('replaces a closed browser without terminating Node for an orphaned JS promise', async () => {
    jest.useFakeTimers()
    const first = fakeBrowser()
    const second = fakeBrowser()
    const pending = deferred()
    const onUnrecoverableRecycle = jest.fn()
    const connect = jest.fn()
        .mockResolvedValueOnce({ browser: first })
        .mockResolvedValueOnce({ browser: second })
    const manager = createBrowserManager({
        connect,
        recycleDrainTimeoutMs: 25,
        onUnrecoverableRecycle,
    })

    try {
        await manager.start()
        manager.trackPendingOperation(pending.promise)
        const recycling = settle(manager.recycle('manual'))
        await jest.advanceTimersByTimeAsync(25)

        await expect(recycling).resolves.toMatchObject({
            status: 'fulfilled',
            value: second,
        })
        expect(onUnrecoverableRecycle).not.toHaveBeenCalled()
        expect(connect).toHaveBeenCalledTimes(2)
        expect(manager.isReady()).toBe(true)
        expect((await manager.snapshot()).browserPendingOperations).toBe(0)

        pending.resolve()
        await jest.advanceTimersByTimeAsync(0)
        await manager.close()
    } finally {
        pending.resolve()
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('shutdown retires old promises after confirming the browser is closed', async () => {
    const first = fakeBrowser()
    const pending = deferred()
    const closed = deferred()
    first.close.mockReturnValue(closed.promise)
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser: first }),
        recycleDrainTimeoutMs: 1000,
    })

    await manager.start()
    manager.trackPendingOperation(pending.promise)
    const closing = settle(manager.close())
    await flushPromises()

    expect(first.close).toHaveBeenCalledTimes(1)
    expect((await manager.snapshot()).browserPendingOperations).toBe(1)

    closed.resolve()
    await expect(closing).resolves.toEqual({ status: 'fulfilled', value: undefined })
    expect((await manager.snapshot()).browserPendingOperations).toBe(0)
    pending.resolve()
})

test('container memory pressure escalates an ordinary drain once and stops monitoring on close', async () => {
    jest.useFakeTimers()
    let usedBytes = 400
    const listener = jest.fn()
    const logger = { info: jest.fn(), warn: jest.fn() }
    const manager = createBrowserManager({
        connect: async () => ({ browser: fakeBrowser() }),
        containerMemoryUsage: () => ({ usedBytes, limitBytes: 1000 }),
        memoryUsage: () => ({ heapUsed: 1 }),
        recycleMaxJobs: 1,
        logger,
    })
    manager.onRecycleRequest(listener)
    try {
        await manager.start()
        await jest.advanceTimersByTimeAsync(500)
        expect(listener).not.toHaveBeenCalled()

        manager.recordJobSettled()
        expect(listener).toHaveBeenLastCalledWith('max_jobs')
        usedBytes = 860
        await jest.advanceTimersByTimeAsync(1500)
        expect(listener.mock.calls).toEqual([['max_jobs'], ['container_memory']])
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
            event: 'browser_memory_pressure',
        }))

        await manager.close()
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        await manager.close()
        jest.useRealTimers()
    }
})

test('does not monitor container memory without a readable finite cgroup limit', async () => {
    jest.useFakeTimers()
    const manager = createBrowserManager({
        connect: async () => ({ browser: fakeBrowser() }),
        containerMemoryUsage: () => null,
    })
    try {
        await manager.start()
        expect(jest.getTimerCount()).toBe(0)
        await manager.close()
    } finally {
        await manager.close()
        jest.useRealTimers()
    }
})

test('requests one recycle when max jobs is reached', async () => {
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser: fakeBrowser() }),
        recycleMaxJobs: 2,
        recycleHeapUsedBytes: 1000,
        memoryUsage: () => ({ heapUsed: 1 }),
    })
    const listener = jest.fn()
    manager.onRecycleRequest(listener)
    await manager.start()

    manager.recordJobSettled()
    manager.recordJobSettled()
    manager.recordJobSettled()

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith('max_jobs')
    await manager.close()
})

test('requests a heap recycle before the max-jobs threshold', async () => {
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser: fakeBrowser() }),
        recycleMaxJobs: 100,
        recycleHeapUsedBytes: 500,
        memoryUsage: () => ({ heapUsed: 501 }),
    })
    const listener = jest.fn()
    manager.onRecycleRequest(listener)
    await manager.start()

    manager.recordJobSettled()

    expect(listener).toHaveBeenCalledWith('heap_limit')
    await manager.close()
})

test('does not repeat heap recycling until memory recovers below the low-water mark', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const third = fakeBrowser()
    let heapUsed = 501
    const manager = createBrowserManager({
        connect: jest.fn()
            .mockResolvedValueOnce({ browser: first })
            .mockResolvedValueOnce({ browser: second })
            .mockResolvedValueOnce({ browser: third }),
        recycleMaxJobs: 100,
        recycleHeapUsedBytes: 500,
        memoryUsage: () => ({ heapUsed }),
    })
    const listener = jest.fn()
    manager.onRecycleRequest(listener)
    await manager.start()

    manager.recordJobSettled()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith('heap_limit')

    await manager.recycle('heap_limit')
    manager.recordJobSettled()
    manager.recordJobSettled()
    expect(listener).toHaveBeenCalledTimes(1)

    heapUsed = 399
    manager.recordJobSettled()
    expect(listener).toHaveBeenCalledTimes(1)

    heapUsed = 501
    manager.recordJobSettled()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenLastCalledWith('heap_limit')

    await manager.recycle('heap_limit')
    expect(manager.getBrowser()).toBe(third)
    await manager.close()
})

test('requires recycle listeners to be functions', () => {
    const manager = createBrowserManager({ connect: jest.fn() })

    expect(() => manager.onRecycleRequest()).toThrow(new TypeError(
        'Browser recycle listener must be a function',
    ))
})

test('ignores duplicate and stale disconnect events', async () => {
    const first = fakeBrowser()
    const second = fakeBrowser()
    const reconnectDelay = deferred()
    const connect = jest.fn()
        .mockResolvedValueOnce({ browser: first })
        .mockResolvedValueOnce({ browser: second })
    const sleep = jest.fn().mockReturnValue(reconnectDelay.promise)
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep,
    })
    await manager.start()

    first.emit('disconnected')
    first.emit('disconnected')
    await flushPromises()
    expect(sleep).toHaveBeenCalledTimes(1)
    reconnectDelay.resolve()
    await flushPromises()
    first.emit('disconnected')
    await flushPromises()

    expect(connect).toHaveBeenCalledTimes(2)
    expect(logBrowserDisconnected).toHaveBeenCalledTimes(1)
    expect(manager.getBrowser()).toBe(second)
})

test('does not retry when closed during a retry delay', async () => {
    const retryDelay = deferred()
    const connect = jest.fn().mockRejectedValue(new Error('connect failed'))
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: jest.fn().mockReturnValue(retryDelay.promise),
    })

    const startPromise = manager.start()
    await flushPromises()
    await manager.close()
    await startPromise
    retryDelay.resolve()
    await flushPromises()

    expect(connect).toHaveBeenCalledTimes(1)
    expect(manager.isReady()).toBe(false)
})

test('cancels the default retry timer during close', async () => {
    jest.useFakeTimers()

    try {
        const connect = jest.fn().mockRejectedValue(new Error('connect failed'))
        const manager = createBrowserManager({
            connect,
            launchOptions: {},
            retryDelayMs: 60_000,
        })

        const startOutcome = settle(manager.start())
        await Promise.resolve()
        await Promise.resolve()
        expect(jest.getTimerCount()).toBe(1)

        const closeOutcome = settle(manager.close())
        const [startResult, closeResult] = await Promise.all([startOutcome, closeOutcome])

        expect(startResult.status).toBe('fulfilled')
        expect(closeResult.status).toBe('fulfilled')
        expect(connect).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('closes a browser that arrives after shutdown starts', async () => {
    const browser = fakeBrowser()
    const connection = deferred()
    const connect = jest.fn().mockReturnValue(connection.promise)
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    const startPromise = manager.start()
    const closePromise = manager.close()
    connection.resolve({ browser })
    await Promise.all([startPromise, closePromise])

    expect(browser.close).toHaveBeenCalledTimes(1)
    expect(manager.isReady()).toBe(false)
    expect(() => manager.getBrowser()).toThrow(expect.objectContaining({
        code: 'BROWSER_NOT_READY',
    }))
})

test('propagates failure while closing a browser that arrives during shutdown', async () => {
    const cleanupError = new Error('late browser cleanup failed')
    const browser = fakeBrowser()
    browser.close.mockRejectedValue(cleanupError)
    const connection = deferred()
    const manager = createBrowserManager({
        connect: jest.fn().mockReturnValue(connection.promise),
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    const startOutcome = settle(manager.start())
    const closeOutcome = settle(manager.close())
    connection.resolve({ browser })
    const [startResult, closeResult] = await Promise.all([startOutcome, closeOutcome])

    expect(startResult).toEqual({ status: 'rejected', reason: cleanupError })
    expect(closeResult).toEqual({ status: 'rejected', reason: cleanupError })
    expect(browser.close).toHaveBeenCalledTimes(1)
    expect(manager.isReady()).toBe(false)
})

test('rejects and closes a browser handle without a disconnect listener contract', async () => {
    const browser = { close: jest.fn().mockResolvedValue() }
    const retryDelay = deferred()
    const connect = jest.fn().mockResolvedValue({ browser })
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: jest.fn().mockReturnValue(retryDelay.promise),
    })

    const startOutcome = settle(manager.start())
    await flushPromises()
    const closeOutcome = settle(manager.close())
    const [startResult, closeResult] = await Promise.all([startOutcome, closeOutcome])
    retryDelay.resolve()

    expect(startResult.status).toBe('rejected')
    expect(startResult.reason.message).toMatch(/once/)
    expect(closeResult.status).toBe('fulfilled')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(browser.close).toHaveBeenCalledTimes(1)
    expect(logBrowserLaunchSuccess).not.toHaveBeenCalled()
    expect(manager.isReady()).toBe(false)
})

test('surfaces cleanup failure for a malformed browser handle', async () => {
    const cleanupError = new Error('malformed browser cleanup failed')
    const browser = { close: jest.fn().mockRejectedValue(cleanupError) }
    const sleep = jest.fn().mockRejectedValue(new Error('unexpected retry'))
    const manager = createBrowserManager({
        connect: jest.fn().mockResolvedValue({ browser }),
        launchOptions: {},
        retryDelayMs: 1,
        sleep,
    })

    const startResult = await settle(manager.start())
    await manager.close()

    expect(startResult).toEqual({ status: 'rejected', reason: cleanupError })
    expect(browser.close).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(logBrowserLaunchSuccess).not.toHaveBeenCalled()
    expect(manager.isReady()).toBe(false)
})

test('rejects a browser handle without a close contract', async () => {
    const browser = { once: jest.fn() }
    const connect = jest.fn().mockResolvedValue({ browser })
    const manager = createBrowserManager({
        connect,
        launchOptions: {},
        retryDelayMs: 1,
        sleep: () => Promise.resolve(),
    })

    const startResult = await settle(manager.start())
    await manager.close()

    expect(startResult.status).toBe('rejected')
    expect(startResult.reason.message).toMatch(/close/)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(browser.once).not.toHaveBeenCalled()
    expect(logBrowserLaunchSuccess).not.toHaveBeenCalled()
    expect(manager.isReady()).toBe(false)
})
