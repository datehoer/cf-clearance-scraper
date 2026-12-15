const closedContexts = new WeakSet()
const closedPages = new WeakSet()

function serviceError(code, statusCode, retryable) {
    return Object.assign(new Error(code), { code, statusCode, retryable })
}

async function closeContext(context) {
    if (!context || closedContexts.has(context)) return
    closedContexts.add(context)
    try {
        await context.close()
    } catch (error) {
        if (!String(error?.message).includes('Target.disposeBrowserContext')) throw error
    }
}

async function closePage(page) {
    if (!page || closedPages.has(page)) return
    closedPages.add(page)

    try {
        await page.close()
    } catch (error) {
        const message = String(error?.message)
        if (
            message.includes('Target.closeTarget')
            || message.includes('Target page, context or browser has been closed')
        ) return
        throw error
    }
}

function toOutcome(promise) {
    return Promise.resolve(promise).then(
        value => ({ status: 'fulfilled', value }),
        reason => ({ status: 'rejected', reason }),
    )
}

function callAsOutcome(operation) {
    try {
        return toOutcome(operation())
    } catch (error) {
        return Promise.resolve({ status: 'rejected', reason: error })
    }
}

function attachCleanupError(primaryError, cleanupError) {
    if (
        !primaryError ||
        primaryError === cleanupError ||
        !['object', 'function'].includes(typeof primaryError)
    ) return

    try {
        if (primaryError.cleanupError === undefined) {
            primaryError.cleanupError = cleanupError
        }
    } catch (error) {}
}

function createLifecycleControl(signal, timeoutMs) {
    let error
    let resolveControl
    let released = false
    let listenerInstalled = false
    const controller = new AbortController()
    const outcome = new Promise(resolve => {
        resolveControl = resolve
    })
    const stop = nextError => {
        if (error) return error
        error = nextError
        controller.abort(error)
        resolveControl({ status: 'rejected', reason: error })
        return error
    }
    const onAbort = () => stop(serviceError('REQUEST_ABORTED', 499, false))
    const timer = setTimeout(
        () => stop(serviceError('BROWSER_TIMEOUT', 504, true)),
        timeoutMs,
    )

    try {
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true })
            listenerInstalled = true
        }
    } catch (setupError) {
        clearTimeout(timer)
        throw setupError
    }
    if (signal?.aborted) onAbort()

    return {
        outcome,
        get error() {
            return error
        },
        get signal() {
            return controller.signal
        },
        release() {
            if (released) return
            released = true
            clearTimeout(timer)
            if (listenerInstalled) signal.removeEventListener('abort', onAbort)
        },
    }
}

function cleanupTimeoutError(resource) {
    return serviceError(`BROWSER_${String(resource).toUpperCase()}_CLEANUP_TIMEOUT`, 503, true)
}

async function runBrowserCleanup(resource, operation, {
    cleanupTimeoutMs,
    metrics,
    onCleanupTimeout,
} = {}) {
    const finishMetric = (() => {
        try {
            return metrics?.startBrowserCleanup?.(resource) || (() => {})
        } catch (_error) {
            return () => {}
        }
    })()
    const finishCleanupMetric = details => {
        try {
            finishMetric(details)
        } catch (_error) {}
    }
    const cleanupOutcome = callAsOutcome(operation)
    const timeoutMs = Number(cleanupTimeoutMs)

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        const result = await cleanupOutcome
        finishCleanupMetric({ outcome: result.status === 'fulfilled' ? 'success' : 'failure' })
        if (result.status === 'rejected') throw result.reason
        return result.value
    }

    let timer = null
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs)
    })
    const result = await Promise.race([cleanupOutcome, timeout])
    if (timer !== null) clearTimeout(timer)

    if (result.status === 'timeout') {
        finishCleanupMetric({ outcome: 'timeout', durationMs: timeoutMs, settled: false })
        void cleanupOutcome.then(() => finishCleanupMetric({ settled: true }))
        try {
            onCleanupTimeout?.(resource, cleanupOutcome)
        } catch (_error) {}
        throw cleanupTimeoutError(resource)
    }
    finishCleanupMetric({ outcome: result.status === 'fulfilled' ? 'success' : 'failure' })
    if (result.status === 'rejected') throw result.reason
    return result.value
}

async function safeCloseContext(context, options) {
    return runBrowserCleanup('context', () => closeContext(context), options)
}

async function safeClosePage(page, primaryError, options) {
    try {
        return await runBrowserCleanup('page', () => closePage(page), options)
    } catch (error) {
        if (primaryError) {
            attachCleanupError(primaryError, error)
            return undefined
        }
        throw error
    }
}

function observeLateAcquisition(creationOutcome, primaryError, cleanupOptions) {
    void creationOutcome.then(outcome => {
        if (outcome.status !== 'fulfilled') return

        void safeCloseContext(outcome.value, cleanupOptions)
            .catch(error => attachCleanupError(primaryError, error))
    })
}

const PROXY_SCHEMES = new Set(['http', 'https', 'socks5'])

// Playwright takes the proxy transport in the server URL. Firefox supports
// http://, https:// and socks5://, but not SOCKS5 credentials -- it throws
// "Browser does not support socks5 proxy authentication" from newContext.
function proxyOptions(proxy) {
    if (!proxy) return undefined
    const scheme = proxy.scheme || 'http'
    if (!PROXY_SCHEMES.has(scheme)) {
        throw serviceError('Unsupported proxy scheme', 400, false)
    }
    if (scheme === 'socks5' && (proxy.username || proxy.password)) {
        throw serviceError('SOCKS5 proxy authentication is not supported', 400, false)
    }
    return {
        server: `${scheme}://${proxy.host}:${proxy.port}`,
        username: proxy.username,
        password: proxy.password,
    }
}

async function withBrowserContext({
    browser,
    proxy,
    signal,
    timeoutMs,
    cleanupTimeoutMs,
    metrics,
    onCleanupTimeout,
    onOperationDetached,
}, operation) {
    const contextProxy = proxyOptions(proxy)
    const control = createLifecycleControl(signal, timeoutMs)
    const cleanupOptions = { cleanupTimeoutMs, metrics, onCleanupTimeout }

    try {
        if (control.error) throw control.error

        const creationOutcome = callAsOutcome(() => browser.newContext({
            proxy: contextProxy,
        }))
        const acquisition = await Promise.race([creationOutcome, control.outcome])

        if (acquisition.status === 'rejected') {
            if (acquisition.reason === control.error) {
                try {
                    onCleanupTimeout?.('context', creationOutcome)
                } catch (_error) {}
                observeLateAcquisition(creationOutcome, acquisition.reason, cleanupOptions)
            }
            throw acquisition.reason
        }

        const context = acquisition.value
        const operationOutcome = control.error
            ? Promise.resolve({ status: 'rejected', reason: control.error })
            : callAsOutcome(() => operation(context, { signal: control.signal }))
        const winner = control.error
            ? { source: 'operation', result: await operationOutcome }
            : await Promise.race([
                operationOutcome.then(result => ({ source: 'operation', result })),
                control.outcome.then(result => ({ source: 'control', result })),
            ])
        const operationResult = winner.result
        if (winner.source !== 'operation') {
            try {
                onOperationDetached?.(operationOutcome)
            } catch (_error) {}
        }
        const finalState = {
            primaryError: operationResult.status === 'rejected'
                ? operationResult.reason
                : undefined,
        }
        const cleanupResult = await callAsOutcome(
            () => safeCloseContext(context, cleanupOptions),
        )
        let operationCleanupResult = { status: 'fulfilled' }
        if (winner.source !== 'operation') {
            if (Number.isFinite(Number(cleanupTimeoutMs)) && Number(cleanupTimeoutMs) > 0) {
                operationCleanupResult = await callAsOutcome(() => runBrowserCleanup(
                    'operation',
                    () => operationOutcome.then(() => undefined),
                    cleanupOptions,
                ))
            } else {
                try {
                    onCleanupTimeout?.('operation', operationOutcome)
                } catch (_error) {}
            }
        }

        if (finalState.primaryError) {
            if (cleanupResult.status === 'rejected') {
                attachCleanupError(finalState.primaryError, cleanupResult.reason)
            }
            if (operationCleanupResult.status === 'rejected') {
                attachCleanupError(finalState.primaryError, operationCleanupResult.reason)
            }
            throw finalState.primaryError
        }
        if (cleanupResult.status === 'rejected') {
            finalState.primaryError = cleanupResult.reason
            throw cleanupResult.reason
        }
        if (operationCleanupResult.status === 'rejected') throw operationCleanupResult.reason

        return operationResult.value
    } finally {
        control.release()
    }
}

module.exports = {
    serviceError,
    runBrowserCleanup,
    safeCloseContext,
    safeClosePage,
    withBrowserContext,
}
