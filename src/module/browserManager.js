const { readFileSync } = require('node:fs')
const {
    logBrowserLaunchStart,
    logBrowserLaunchSuccess,
    logBrowserLaunchFailure,
    logBrowserDisconnected,
} = require('./browserDiagnostics')

const HEAP_RECYCLE_REARM_RATIO = 0.8
const CONTAINER_MEMORY_RECYCLE_RATIO = 0.85

function readContainerMemoryUsage() {
    try {
        const usedBytes = Number(readFileSync('/sys/fs/cgroup/memory.current', 'utf8'))
        const limitBytes = Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8'))
        if (!Number.isFinite(usedBytes) || usedBytes < 0
            || !Number.isFinite(limitBytes) || limitBytes <= 0) return null
        return { usedBytes, limitBytes }
    } catch (_error) {
        return null
    }
}

function defaultSleep(delayMs) {
    return new Promise(resolve => setTimeout(resolve, delayMs))
}

function createBrowserManager({
    connect,
    launchOptions = {},
    retryDelayMs = 3000,
    sleep = defaultSleep,
    logger,
    metrics,
    recycleMaxJobs = 10,
    recycleHeapUsedBytes = 256 * 1024 * 1024,
    recycleDrainTimeoutMs = 10000,
    memoryUsage = process.memoryUsage,
    containerMemoryUsage = readContainerMemoryUsage,
    onUnrecoverableRecycle,
} = {}) {
    if (typeof connect !== 'function') {
        throw new TypeError('BrowserManager requires a connect function')
    }
    if (!Number.isFinite(recycleMaxJobs)) recycleMaxJobs = 10
    if (!Number.isFinite(recycleHeapUsedBytes)) recycleHeapUsedBytes = 256 * 1024 * 1024
    if (!Number.isFinite(recycleDrainTimeoutMs) || recycleDrainTimeoutMs <= 0) {
        recycleDrainTimeoutMs = 10000
    }

    let browser = null
    let starting = null
    let stopping = false
    let closing = null
    let launchAttempt = 0
    let retryTimer = null
    let finishDefaultRetry = null
    let memoryCheckTimer = null
    const readyListeners = new Set()
    const recycleListeners = new Set()
    let readinessGeneration = 0
    let browserGeneration = 0
    let jobsSinceRestart = 0
    let heapRecycleArmed = true
    let pendingRecycleReason = null
    let recycling = null
    const pendingOperations = new Set()
    const trackedOperationPromises = new WeakMap()
    const usesDefaultSleep = sleep === defaultSleep
    const usesStructuredObservability = Boolean(logger || metrics)
    let signalStopped
    const stopped = new Promise(resolve => {
        signalStopped = resolve
    })

    function safely(operation) {
        try {
            const result = operation()

            if (result && typeof result.then === 'function') {
                Promise.resolve(result).catch(() => undefined)
            }
        } catch (_error) {
            // Observers must never affect browser lifecycle behavior.
        }
    }

    function onReadyChange(listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Browser readiness listener must be a function')
        }

        readyListeners.add(listener)
        return () => readyListeners.delete(listener)
    }

    function onRecycleRequest(listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Browser recycle listener must be a function')
        }

        recycleListeners.add(listener)
        return () => recycleListeners.delete(listener)
    }

    function notifyReadyChange(value) {
        const generation = ++readinessGeneration

        for (const listener of [...readyListeners]) {
            if (generation !== readinessGeneration) break
            safely(() => listener(value))
        }
    }

    function setBrowserReady(value) {
        safely(() => metrics?.setBrowserReady?.(value))
    }

    function reportLaunchStart(launchContext) {
        if (!usesStructuredObservability) {
            safely(() => logBrowserLaunchStart(launchContext))
            return
        }
        safely(() => logger?.info?.({
            event: 'browser_connect_started',
            attempt: launchContext.attempt,
        }))
    }

    function reportLaunchSuccess(result, launchContext) {
        if (!usesStructuredObservability) {
            safely(() => logBrowserLaunchSuccess(result, launchContext))
            return
        }
        setBrowserReady(true)
        safely(() => logger?.info?.({
            event: 'browser_ready',
            attempt: launchContext.attempt,
            browserReady: true,
            outcome: 'success',
        }))
    }

    function reportLaunchFailure(error, launchContext) {
        if (!usesStructuredObservability) {
            safely(() => logBrowserLaunchFailure(error, launchContext))
            return
        }
        setBrowserReady(false)
        safely(() => logger?.error?.({
            event: 'browser_connect_failed',
            attempt: launchContext.attempt,
            browserReady: false,
            outcome: 'failure',
            error,
        }))
    }

    function reportDisconnected(launchContext) {
        if (!usesStructuredObservability) {
            safely(() => logBrowserDisconnected(launchContext))
            return
        }
        setBrowserReady(false)
        safely(() => metrics?.browserRestarted?.())
        safely(() => logger?.info?.({
            event: 'browser_disconnected',
            attempt: launchContext.attempt,
            browserReady: false,
            outcome: 'failure',
        }))
    }

    setBrowserReady(false)

    function startMemoryMonitor() {
        if (memoryCheckTimer !== null || containerMemoryUsage() === null) return
        memoryCheckTimer = setInterval(() => {
            if (stopping || !browser) return
            const usage = containerMemoryUsage()
            if (!usage || usage.usedBytes < usage.limitBytes * CONTAINER_MEMORY_RECYCLE_RATIO) return
            if (requestRecycle('container_memory')) {
                safely(() => logger?.warn?.({
                    event: 'browser_memory_pressure',
                    reason: 'container_memory',
                    memoryUsedBytes: usage.usedBytes,
                    memoryLimitBytes: usage.limitBytes,
                    browserGeneration,
                    message: `Container memory ${usage.usedBytes}/${usage.limitBytes} bytes; recycling browser`,
                }))
            }
        }, 500)
        memoryCheckTimer.unref?.()
    }

    function waitForDefaultRetry() {
        return new Promise(resolve => {
            finishDefaultRetry = resolve
            retryTimer = setTimeout(() => {
                retryTimer = null
                finishDefaultRetry = null
                resolve(!stopping)
            }, retryDelayMs)
        })
    }

    function cancelDefaultRetry() {
        if (retryTimer === null) return

        clearTimeout(retryTimer)
        retryTimer = null
        const finishRetry = finishDefaultRetry
        finishDefaultRetry = null
        finishRetry(false)
    }

    function waitForRetry() {
        if (usesDefaultSleep) return waitForDefaultRetry()

        let delay

        try {
            delay = Promise.resolve(sleep(retryDelayMs))
        } catch (error) {
            delay = Promise.reject(error)
        }

        return Promise.race([
            delay.then(() => !stopping),
            stopped.then(() => false),
        ])
    }

    function closeBrowser(browserToClose) {
        if (typeof browserToClose?.close !== 'function') return Promise.resolve()
        return browserToClose.close()
    }

    function missingBrowserMethods(browserHandle) {
        return ['once', 'close'].filter(method => typeof browserHandle?.[method] !== 'function')
    }

    async function rejectBrowserHandle(browserHandle, error, launchContext) {
        let failure = error

        if (typeof browserHandle?.close === 'function') {
            try {
                await closeBrowser(browserHandle)
            } catch (cleanupError) {
                failure = cleanupError
            }
        }

        reportLaunchFailure(failure, launchContext)
        throw failure
    }

    function scheduleReconnect(disconnectedBrowser, launchContext) {
        if (stopping || browser !== disconnectedBrowser) return

        browser = null
        reportDisconnected(launchContext)
        notifyReadyChange(false)

        const activeStart = starting
        const reconnect = Promise.resolve(activeStart)
            .catch(() => undefined)
            .then(() => {
                if (stopping || browser) return null
                return beginStart(true)
            })

        reconnect.catch(error => {
            if (!stopping) reportLaunchFailure(error, launchContext)
        })
    }

    async function launchUntilReady(delayFirstAttempt) {
        if (delayFirstAttempt && !(await waitForRetry())) return null

        while (!stopping && !browser) {
            const launchContext = {
                ...launchOptions,
                attempt: ++launchAttempt,
                retryDelayMs,
            }

            reportLaunchStart(launchContext)

            let result

            try {
                result = await connect(launchOptions)
            } catch (error) {
                reportLaunchFailure(error, launchContext)

                if (stopping || !(await waitForRetry())) return null
                continue
            }

            const connectedBrowser = result?.browser

            if (!connectedBrowser) {
                const error = new Error('Browser connection did not return a browser')
                reportLaunchFailure(error, launchContext)

                if (stopping || !(await waitForRetry())) return null
                continue
            }

            const missingMethods = missingBrowserMethods(connectedBrowser)

            if (missingMethods.length > 0) {
                const error = new TypeError(
                    `Browser handle must provide ${missingMethods.join(' and ')} method${missingMethods.length > 1 ? 's' : ''}`,
                )
                await rejectBrowserHandle(connectedBrowser, error, launchContext)
            }

            if (stopping) {
                try {
                    await closeBrowser(connectedBrowser)
                } catch (error) {
                    reportLaunchFailure(error, launchContext)
                    throw error
                }
                return null
            }

            try {
                connectedBrowser.once('disconnected', () => {
                    scheduleReconnect(connectedBrowser, launchContext)
                })
            } catch (error) {
                await rejectBrowserHandle(connectedBrowser, error, launchContext)
            }

            browser = connectedBrowser
            browserGeneration += 1
            jobsSinceRestart = 0
            startMemoryMonitor()
            reportLaunchSuccess({ browser: connectedBrowser }, launchContext)
            notifyReadyChange(true)

            return connectedBrowser
        }

        return browser
    }

    function beginStart(delayFirstAttempt = false) {
        if (stopping) return Promise.resolve(null)
        if (browser) return Promise.resolve(browser)
        if (starting) return starting

        const operation = launchUntilReady(delayFirstAttempt)
        let startPromise
        startPromise = operation.finally(() => {
            if (starting === startPromise) starting = null
        })
        starting = startPromise

        return startPromise
    }

    function start() {
        return beginStart()
    }

    function isReady() {
        return !stopping && Boolean(browser)
    }

    function getBrowser() {
        if (!isReady()) {
            const error = new Error('Browser is not ready')
            error.code = 'BROWSER_NOT_READY'
            throw error
        }

        return browser
    }

    function trackPendingOperation(operation) {
        if (!operation || typeof operation.then !== 'function') return null
        if (['object', 'function'].includes(typeof operation)) {
            const existing = trackedOperationPromises.get(operation)
            if (existing) return existing
        }
        let tracked
        tracked = Promise.resolve(operation)
            .catch(() => undefined)
            .finally(() => pendingOperations.delete(tracked))
        pendingOperations.add(tracked)
        if (['object', 'function'].includes(typeof operation)) {
            trackedOperationPromises.set(operation, tracked)
        }
        return tracked
    }

    function retireClosedBrowserOperations() {
        const count = pendingOperations.size
        pendingOperations.clear()
        if (count > 0) safely(() => logger?.warn?.({
            event: 'browser_operations_retired',
            message: `Retired ${count} pending operations after closing the browser`,
        }))
    }

    async function runBounded(operation, code, message) {
        const outcome = Promise.resolve().then(operation).then(
            value => ({ status: 'fulfilled', value }),
            reason => ({ status: 'rejected', reason }),
        )
        let timer = null
        const timeout = new Promise(resolve => {
            timer = setTimeout(() => resolve({ status: 'timeout' }), recycleDrainTimeoutMs)
        })
        const result = await Promise.race([outcome, timeout])
        if (timer !== null) clearTimeout(timer)
        if (result.status === 'timeout') {
            const error = new Error(message)
            error.code = code
            throw error
        }
        if (result.status === 'rejected') throw result.reason
        return result.value
    }

    async function drainPendingOperations() {
        const startedAt = Date.now()
        while (pendingOperations.size > 0) {
            const remainingMs = recycleDrainTimeoutMs - (Date.now() - startedAt)
            if (remainingMs <= 0) {
                const error = new Error('Browser operations did not drain before recycle deadline')
                error.code = 'BROWSER_OPERATION_DRAIN_TIMEOUT'
                throw error
            }
            let timer = null
            const timeout = new Promise(resolve => {
                timer = setTimeout(() => resolve(false), remainingMs)
            })
            const drained = await Promise.race([
                Promise.allSettled([...pendingOperations]).then(() => true),
                timeout,
            ])
            if (timer !== null) clearTimeout(timer)
            if (!drained) {
                const error = new Error('Browser operations did not drain before recycle deadline')
                error.code = 'BROWSER_OPERATION_DRAIN_TIMEOUT'
                throw error
            }
        }
    }

    function requestRecycle(reason = 'manual', pendingOperation) {
        trackPendingOperation(pendingOperation)
        if (stopping || recycling !== null) return false
        // Memory pressure must be able to interrupt an ordinary drain that is
        // waiting on long-running jobs, before the container reaches its limit.
        if (pendingRecycleReason !== null
            && (reason !== 'container_memory' || pendingRecycleReason === reason)) return false

        pendingRecycleReason = reason
        for (const listener of [...recycleListeners]) {
            safely(() => listener(reason))
        }
        return true
    }

    function recordJobSettled() {
        if (!isReady()) return
        jobsSinceRestart += 1

        let heapUsed = 0
        try {
            heapUsed = Number(memoryUsage()?.heapUsed) || 0
        } catch (_error) {}

        if (heapUsed < recycleHeapUsedBytes * HEAP_RECYCLE_REARM_RATIO) {
            heapRecycleArmed = true
        }

        if (heapRecycleArmed && heapUsed >= recycleHeapUsedBytes) {
            const requested = requestRecycle('heap_limit')
            if (requested) heapRecycleArmed = false
        } else if (jobsSinceRestart >= recycleMaxJobs) {
            requestRecycle('max_jobs')
        }
    }

    function recycle(reason = pendingRecycleReason || 'manual') {
        if (recycling !== null) return recycling
        if (stopping) {
            safely(() => metrics?.browserRecycle?.({ reason, outcome: 'skipped' }))
            return Promise.resolve(null)
        }

        pendingRecycleReason = null
        safely(() => metrics?.browserRecycle?.({ reason, outcome: 'started' }))
        recycling = (async () => {
            const browserToClose = browser
            if (!browserToClose) {
                safely(() => metrics?.browserRecycle?.({ reason, outcome: 'skipped' }))
                await drainPendingOperations()
                return beginStart()
            }

            browser = null
            setBrowserReady(false)
            notifyReadyChange(false)

            let closeError = null
            try {
                await runBounded(
                    () => closeBrowser(browserToClose),
                    'BROWSER_RECYCLE_CLOSE_TIMEOUT',
                    'Browser did not close before recycle deadline',
                )
            } catch (error) {
                closeError = error
            }

            if (closeError !== null) throw closeError
            // A successfully closed Playwright browser is disposed. Old JS
            // promises cannot keep that browser alive or block its replacement.
            retireClosedBrowserOperations()
            const nextBrowser = await beginStart()
            safely(() => metrics?.browserRecycle?.({ reason, outcome: 'success' }))
            return nextBrowser
        })().catch(error => {
            safely(() => metrics?.browserRecycle?.({ reason, outcome: 'failure' }))
            safely(() => onUnrecoverableRecycle?.(error))
            throw error
        }).finally(() => {
            recycling = null
        })

        return recycling
    }

    async function snapshot() {
        const capturedBrowser = browser
        let memory
        try { memory = containerMemoryUsage() } catch (_error) {}
        const base = {
            browserReady: isReady(),
            browserContexts: 0,
            browserPages: 0,
            browserTargets: 0,
            browserDisconnectListeners: 0,
            browserGeneration,
            browserJobsSinceRestart: jobsSinceRestart,
            browserRecycleInProgress: recycling !== null,
            browserPendingOperations: pendingOperations.size,
            containerMemoryUsedBytes: memory?.usedBytes,
            containerMemoryLimitBytes: memory?.limitBytes,
        }
        if (!capturedBrowser) return base

        try {
            const contexts = capturedBrowser.contexts?.()
            if (Array.isArray(contexts)) base.browserContexts = contexts.length
        } catch (_error) {}
        try {
            const pages = (capturedBrowser.contexts?.() || []).flatMap(context => context.pages())
            base.browserPages = pages.length
            // Patchright exposes page targets through contexts, not a separate targets API.
            base.browserTargets = pages.length
        } catch (_error) {}
        try {
            base.browserDisconnectListeners = Number(
                capturedBrowser.listenerCount?.('disconnected'),
            ) || 0
        } catch (_error) {}

        return base
    }

    async function finishClose(browserToClose, pendingStart, pendingRecycle) {
        const results = await Promise.allSettled([
            runBounded(
                () => closeBrowser(browserToClose),
                'BROWSER_SHUTDOWN_CLOSE_TIMEOUT',
                'Browser did not close before shutdown deadline',
            ),
            pendingStart || Promise.resolve(),
            pendingRecycle || Promise.resolve(),
        ])
        const drainResult = await Promise.resolve()
            .then(() => {
                if (browserToClose && results[0].status === 'fulfilled') {
                    retireClosedBrowserOperations()
                    return
                }
                return drainPendingOperations()
            })
            .then(
                () => ({ status: 'fulfilled' }),
                reason => ({ status: 'rejected', reason }),
            )
        results.push(drainResult)
        const failure = results.find(result => result.status === 'rejected')

        if (failure) throw failure.reason
    }

    function close() {
        if (closing) return closing

        stopping = true
        clearInterval(memoryCheckTimer)
        memoryCheckTimer = null
        const browserToClose = browser
        const pendingStart = starting
        const pendingRecycle = recycling
        browser = null
        let resolveClosing
        let rejectClosing
        closing = new Promise((resolve, reject) => {
            resolveClosing = resolve
            rejectClosing = reject
        })
        finishClose(browserToClose, pendingStart, pendingRecycle).then(resolveClosing, rejectClosing)
        setBrowserReady(false)
        notifyReadyChange(false)
        readyListeners.clear()
        recycleListeners.clear()
        cancelDefaultRetry()
        signalStopped()

        return closing
    }

    return {
        start,
        close,
        isReady,
        getBrowser,
        onReadyChange,
        onRecycleRequest,
        requestRecycle,
        trackPendingOperation,
        recordJobSettled,
        recycle,
        snapshot,
    }
}

module.exports = {
    createBrowserManager,
}
