function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })

    return { promise, resolve, reject }
}

function fakeBrowser(context) {
    return {
        newContext: jest.fn().mockResolvedValue(context),
    }
}

function settle(promise) {
    return promise.then(
        value => ({ status: 'fulfilled', value }),
        reason => ({ status: 'rejected', reason }),
    )
}

function track(promise) {
    const state = { settled: false, result: undefined }
    state.promise = settle(promise).then(result => {
        state.settled = true
        state.result = result
        return result
    })
    return state
}

const {
    safeCloseContext,
    safeClosePage,
    withBrowserContext,
} = require('../src/module/browserTask')

test('closes a page only once', async () => {
    const page = { close: jest.fn().mockResolvedValue() }

    await safeClosePage(page)
    await safeClosePage(page)

    expect(page.close).toHaveBeenCalledTimes(1)
})

test('suppresses an already-closed page target error', async () => {
    const page = {
        close: jest.fn().mockRejectedValue(
            new Error('Protocol error (Target.closeTarget): No target with given id found'),
        ),
    }

    await expect(safeClosePage(page)).resolves.toBeUndefined()
})

test('attaches a page cleanup failure to the primary error', async () => {
    const primaryError = new Error('navigation failed')
    const cleanupError = new Error('browser transport failed')
    const page = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(safeClosePage(page, primaryError)).resolves.toBeUndefined()

    expect(primaryError.cleanupError).toBe(cleanupError)
})

test('returns an unrelated page cleanup failure without a primary error', async () => {
    const cleanupError = new Error('browser transport failed')
    const page = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(safeClosePage(page)).rejects.toBe(cleanupError)
})

test('passes the created context to the operation and closes it once on success', async () => {
    const context = { close: jest.fn().mockResolvedValue() }
    const browser = fakeBrowser(context)
    const operation = jest.fn().mockResolvedValue('result')

    await expect(withBrowserContext({
        browser,
        proxy: { host: 'proxy.example', port: 8080 },
        timeoutMs: 1000,
    }, operation)).resolves.toBe('result')

    expect(browser.newContext).toHaveBeenCalledWith({
        proxy: { server: 'http://proxy.example:8080', username: undefined, password: undefined },
    })
    expect(operation).toHaveBeenCalledWith(context, {
        signal: expect.any(AbortSignal),
    })
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('builds the proxy server URL from the requested scheme', async () => {
    for (const [scheme, expected] of [
        [undefined, 'http://proxy.example:8080'],
        ['http', 'http://proxy.example:8080'],
        ['https', 'https://proxy.example:8080'],
        ['socks5', 'socks5://proxy.example:8080'],
    ]) {
        const context = { close: jest.fn().mockResolvedValue() }
        const browser = fakeBrowser(context)

        await withBrowserContext({
            browser,
            proxy: { host: 'proxy.example', port: 8080, ...(scheme ? { scheme } : {}) },
            timeoutMs: 1000,
        }, jest.fn().mockResolvedValue('result'))

        expect(browser.newContext).toHaveBeenCalledWith({
            proxy: { server: expected, username: undefined, password: undefined },
        })
    }
})

test('refuses SOCKS5 proxy credentials before creating a context', async () => {
    const browser = fakeBrowser({ close: jest.fn() })
    const operation = jest.fn()

    await expect(withBrowserContext({
        browser,
        proxy: { host: 'proxy.example', port: 6666, scheme: 'socks5', username: 'user', password: 'pass' },
        timeoutMs: 1000,
    }, operation)).rejects.toMatchObject({
        code: 'SOCKS5 proxy authentication is not supported', statusCode: 400,
    })

    expect(browser.newContext).not.toHaveBeenCalled()
    expect(operation).not.toHaveBeenCalled()
})

test('closes the context once when the operation fails', async () => {
    const context = { close: jest.fn().mockResolvedValue() }
    const operationError = new Error('operation failed')

    await expect(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 1000,
    }, () => Promise.reject(operationError))).rejects.toBe(operationError)

    expect(context.close).toHaveBeenCalledTimes(1)
})

test('rejects with BROWSER_TIMEOUT and closes the context on timeout', async () => {
    jest.useFakeTimers()
    const context = { close: jest.fn().mockResolvedValue() }
    const operation = deferred()

    try {
        const result = withBrowserContext({
            browser: fakeBrowser(context),
            timeoutMs: 250,
        }, () => operation.promise)
        await jest.advanceTimersByTimeAsync(0)

        jest.advanceTimersByTime(250)

        await expect(result).rejects.toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(context.close).toHaveBeenCalledTimes(1)
        operation.reject(new Error('late operation failure'))
        await jest.advanceTimersByTimeAsync(0)
    } finally {
        operation.resolve()
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('rejects with REQUEST_ABORTED and closes the context when aborted', async () => {
    const context = { close: jest.fn().mockResolvedValue() }
    const controller = new AbortController()
    const operation = deferred()
    const result = withBrowserContext({
        browser: fakeBrowser(context),
        signal: controller.signal,
        timeoutMs: 1000,
    }, () => operation.promise)

    await Promise.resolve()
    controller.abort()

    await expect(result).rejects.toMatchObject({
        code: 'REQUEST_ABORTED',
        statusCode: 499,
        retryable: false,
    })
    expect(context.close).toHaveBeenCalledTimes(1)
    operation.resolve()
})

test('aborts the operation lifecycle signal when the browser deadline wins', async () => {
    jest.useFakeTimers()
    const context = { close: jest.fn().mockResolvedValue() }
    const operation = deferred()
    let operationSignal
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 25,
    }, (_context, lifecycle) => {
        operationSignal = lifecycle.signal
        return operation.promise
    }))

    try {
        await jest.advanceTimersByTimeAsync(0)
        expect(operationSignal.aborted).toBe(false)

        await jest.advanceTimersByTimeAsync(25)

        expect(operationSignal.aborted).toBe(true)
        expect(operationSignal.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(tracked.result.reason).toBe(operationSignal.reason)
    } finally {
        operation.resolve()
        await jest.advanceTimersByTimeAsync(0)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('aborts the operation lifecycle signal when the caller aborts', async () => {
    const context = { close: jest.fn().mockResolvedValue() }
    const operation = deferred()
    const controller = new AbortController()
    let operationSignal
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        signal: controller.signal,
        timeoutMs: 1000,
    }, (_context, lifecycle) => {
        operationSignal = lifecycle.signal
        return operation.promise
    }))

    await new Promise(resolve => setImmediate(resolve))
    expect(operationSignal).toBeDefined()
    controller.abort()
    await tracked.promise

    expect(operationSignal.aborted).toBe(true)
    expect(operationSignal.reason).toMatchObject({
        code: 'REQUEST_ABORTED',
        statusCode: 499,
        retryable: false,
    })
    expect(tracked.result.reason).toBe(operationSignal.reason)
    operation.resolve()
})

test('times out context creation promptly and closes a context that arrives late', async () => {
    jest.useFakeTimers()
    const context = { close: jest.fn().mockResolvedValue() }
    const contextCreation = deferred()
    const browser = {
        newContext: jest.fn().mockReturnValue(contextCreation.promise),
    }
    const operation = jest.fn().mockResolvedValue('result')
    const tracked = track(withBrowserContext({
        browser,
        timeoutMs: 250,
    }, operation))

    try {
        await jest.advanceTimersByTimeAsync(250)

        expect(tracked.settled).toBe(true)
        expect(tracked.result.status).toBe('rejected')
        expect(tracked.result.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(operation).not.toHaveBeenCalled()

        contextCreation.resolve(context)
        await jest.advanceTimersByTimeAsync(0)

        expect(context.close).toHaveBeenCalledTimes(1)
        expect(operation).not.toHaveBeenCalled()
    } finally {
        contextCreation.resolve(context)
        await jest.advanceTimersByTimeAsync(0)
        if (!tracked.settled) await jest.advanceTimersByTimeAsync(1000)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('aborts context creation promptly and closes a context that arrives late', async () => {
    jest.useFakeTimers()
    const context = { close: jest.fn().mockResolvedValue() }
    const contextCreation = deferred()
    const browser = {
        newContext: jest.fn().mockReturnValue(contextCreation.promise),
    }
    const controller = new AbortController()
    const operation = jest.fn().mockResolvedValue('result')
    const result = withBrowserContext({
        browser,
        signal: controller.signal,
        timeoutMs: 1000,
    }, operation)
    const tracked = track(result)

    try {
        controller.abort()
        await jest.advanceTimersByTimeAsync(0)

        expect(tracked.settled).toBe(true)
        expect(tracked.result.status).toBe('rejected')
        expect(tracked.result.reason).toMatchObject({
            code: 'REQUEST_ABORTED',
            statusCode: 499,
            retryable: false,
        })
        expect(operation).not.toHaveBeenCalled()

        contextCreation.resolve(context)
        await jest.advanceTimersByTimeAsync(0)

        expect(context.close).toHaveBeenCalledTimes(1)
        expect(operation).not.toHaveBeenCalled()
    } finally {
        contextCreation.resolve(context)
        await jest.advanceTimersByTimeAsync(0)
        if (!tracked.settled) await jest.advanceTimersByTimeAsync(1000)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('propagates a context creation error before timeout without attempting cleanup', async () => {
    jest.useFakeTimers()
    const creationError = new Error('context creation failed')
    creationError.close = jest.fn().mockResolvedValue()
    const browser = {
        newContext: jest.fn().mockRejectedValue(creationError),
    }
    const operation = jest.fn()

    try {
        await expect(withBrowserContext({
            browser,
            timeoutMs: 1000,
        }, operation)).rejects.toBe(creationError)

        expect(operation).not.toHaveBeenCalled()
        expect(creationError.close).not.toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
    } finally {
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('observes a late context creation rejection after timeout', async () => {
    jest.useFakeTimers()
    const contextCreation = deferred()
    const operation = jest.fn()
    const tracked = track(withBrowserContext({
        browser: {
            newContext: jest.fn().mockReturnValue(contextCreation.promise),
        },
        timeoutMs: 25,
    }, operation))

    try {
        await jest.advanceTimersByTimeAsync(25)
        expect(tracked.result.reason.code).toBe('BROWSER_TIMEOUT')

        contextCreation.reject(new Error('late creation failure'))
        await jest.advanceTimersByTimeAsync(0)

        expect(operation).not.toHaveBeenCalled()
    } finally {
        contextCreation.reject(new Error('late creation failure'))
        await jest.advanceTimersByTimeAsync(0)
        if (!tracked.settled) await jest.advanceTimersByTimeAsync(25)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('preserves an operation error when context cleanup also fails', async () => {
    const operationError = new Error('operation failed')
    const cleanupError = new Error('cleanup failed')
    const context = { close: jest.fn().mockRejectedValue(cleanupError) }

    const result = await settle(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 1000,
    }, () => Promise.reject(operationError)))

    expect(result.status).toBe('rejected')
    expect(result.reason).toBe(operationError)
    expect(result.reason.cleanupError).toBe(cleanupError)
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('preserves BROWSER_TIMEOUT when context cleanup also fails', async () => {
    jest.useFakeTimers()
    const operation = deferred()
    const cleanupError = new Error('cleanup failed')
    const context = { close: jest.fn().mockRejectedValue(cleanupError) }
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 250,
    }, () => operation.promise))

    try {
        await jest.advanceTimersByTimeAsync(250)
        const result = await tracked.promise

        expect(result.status).toBe('rejected')
        expect(result.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(result.reason.cleanupError).toBe(cleanupError)
        expect(result.reason.cleanupError).not.toBe(result.reason)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        operation.resolve()
        await jest.advanceTimersByTimeAsync(0)
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('preserves REQUEST_ABORTED when context cleanup also fails', async () => {
    jest.useFakeTimers()
    const operation = deferred()
    const cleanupError = new Error('cleanup failed')
    const context = { close: jest.fn().mockRejectedValue(cleanupError) }
    const controller = new AbortController()
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        signal: controller.signal,
        timeoutMs: 1000,
    }, () => operation.promise))

    try {
        await jest.advanceTimersByTimeAsync(0)
        controller.abort()
        await jest.advanceTimersByTimeAsync(0)
        const result = await tracked.promise

        expect(result.status).toBe('rejected')
        expect(result.reason).toMatchObject({
            code: 'REQUEST_ABORTED',
            statusCode: 499,
            retryable: false,
        })
        expect(result.reason.cleanupError).toBe(cleanupError)
        expect(result.reason.cleanupError).not.toBe(result.reason)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        operation.resolve()
        await jest.advanceTimersByTimeAsync(0)
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('returns a cleanup error when the operation succeeded', async () => {
    const cleanupError = new Error('cleanup failed')
    const context = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 1000,
    }, () => Promise.resolve('result'))).rejects.toBe(cleanupError)
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('bounds timed-out operation cleanup separately and requests recycle', async () => {
    jest.useFakeTimers()
    const operation = deferred()
    const cleanup = deferred()
    const context = { close: jest.fn().mockReturnValue(cleanup.promise) }
    const onCleanupTimeout = jest.fn()
    const onOperationDetached = jest.fn()
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 250,
        cleanupTimeoutMs: 50,
        onCleanupTimeout,
        onOperationDetached,
    }, () => operation.promise))

    try {
        await jest.advanceTimersByTimeAsync(250)
        expect(tracked.settled).toBe(false)
        expect(onOperationDetached).toHaveBeenCalledWith(expect.any(Promise))
        expect(onCleanupTimeout).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(50)
        expect(tracked.settled).toBe(false)
        await jest.advanceTimersByTimeAsync(50)

        expect(tracked.settled).toBe(true)
        expect(tracked.result.status).toBe('rejected')
        expect(tracked.result.reason).toMatchObject({
            code: 'BROWSER_TIMEOUT',
            statusCode: 504,
            retryable: true,
        })
        expect(tracked.result.reason.cleanupError).toMatchObject({
            code: 'BROWSER_CONTEXT_CLEANUP_TIMEOUT',
            statusCode: 503,
            retryable: true,
        })
        expect(onCleanupTimeout).toHaveBeenCalledWith('context', expect.any(Promise))
        expect(onCleanupTimeout).toHaveBeenCalledWith('operation', expect.any(Promise))
        expect(context.close).toHaveBeenCalledTimes(1)

        cleanup.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        operation.resolve()
        cleanup.resolve()
        await jest.advanceTimersByTimeAsync(0)
        if (!tracked.settled) await jest.advanceTimersByTimeAsync(250)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('observes a late cleanup rejection after the bounded cleanup timeout', async () => {
    jest.useFakeTimers()
    const operation = deferred()
    const cleanup = deferred()
    const cleanupError = new Error('late cleanup failure')
    const context = { close: jest.fn().mockReturnValue(cleanup.promise) }
    const onCleanupTimeout = jest.fn()
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 25,
        cleanupTimeoutMs: 10,
        onCleanupTimeout,
    }, () => operation.promise))

    try {
        await jest.advanceTimersByTimeAsync(25)
        await jest.advanceTimersByTimeAsync(10)
        await jest.advanceTimersByTimeAsync(10)
        const result = await tracked.promise

        expect(result.reason.code).toBe('BROWSER_TIMEOUT')
        expect(result.reason.cleanupError.code).toBe('BROWSER_CONTEXT_CLEANUP_TIMEOUT')

        cleanup.reject(cleanupError)
        await jest.advanceTimersByTimeAsync(0)

        expect(result.reason.cleanupError).not.toBe(cleanupError)
        expect(onCleanupTimeout).toHaveBeenCalledWith('context', expect.any(Promise))
        expect(onCleanupTimeout).toHaveBeenCalledWith('operation', expect.any(Promise))
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        operation.resolve()
        cleanup.resolve()
        await jest.advanceTimersByTimeAsync(0)
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('gives successful operation cleanup its own bounded deadline', async () => {
    jest.useFakeTimers()
    const operation = deferred()
    const cleanup = deferred()
    const context = { close: jest.fn().mockReturnValue(cleanup.promise) }
    const tracked = track(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 250,
        cleanupTimeoutMs: 50,
    }, () => operation.promise))

    try {
        await jest.advanceTimersByTimeAsync(0)
        await jest.advanceTimersByTimeAsync(249)
        operation.resolve('result')
        await jest.advanceTimersByTimeAsync(0)

        expect(context.close).toHaveBeenCalledTimes(1)
        expect(tracked.settled).toBe(false)

        await jest.advanceTimersByTimeAsync(1)

        expect(tracked.settled).toBe(false)
        await jest.advanceTimersByTimeAsync(49)

        expect(tracked.settled).toBe(true)
        expect(tracked.result.status).toBe('rejected')
        expect(tracked.result.reason).toMatchObject({
            code: 'BROWSER_CONTEXT_CLEANUP_TIMEOUT',
            statusCode: 503,
            retryable: true,
        })

        cleanup.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(context.close).toHaveBeenCalledTimes(1)
    } finally {
        operation.resolve('result')
        cleanup.resolve()
        await jest.advanceTimersByTimeAsync(0)
        if (!tracked.settled) await jest.advanceTimersByTimeAsync(250)
        await tracked.promise
        jest.clearAllTimers()
        jest.useRealTimers()
    }
})

test('suppresses a late Target.disposeBrowserContext cleanup error', async () => {
    const context = {
        close: jest.fn().mockRejectedValue(
            new Error('Protocol error (Target.disposeBrowserContext): context not found'),
        ),
    }

    await expect(withBrowserContext({
        browser: fakeBrowser(context),
        timeoutMs: 1000,
    }, () => Promise.resolve('result'))).resolves.toBe('result')
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('does not suppress unrelated cleanup errors', async () => {
    const cleanupError = new Error('browser transport failed')
    const context = { close: jest.fn().mockRejectedValue(cleanupError) }

    await expect(safeCloseContext(context)).rejects.toBe(cleanupError)
    expect(context.close).toHaveBeenCalledTimes(1)
})
