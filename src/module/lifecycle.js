const DEFAULT_GRACE_MS = 195000

function createRequestTracker() {
    let active = 0
    const waiters = new Set()

    function begin() {
        active += 1
        let completed = false

        return function complete() {
            if (completed) return
            completed = true
            active -= 1
            if (active !== 0) return

            for (const resolve of waiters) resolve()
            waiters.clear()
        }
    }

    function waitForInflight() {
        if (active === 0) return Promise.resolve()
        return new Promise(resolve => {
            waiters.add(resolve)
        })
    }

    function inflight() {
        return active
    }

    return { begin, waitForInflight, inflight }
}

function observeOperation(operation) {
    let operationPromise
    try {
        operationPromise = Promise.resolve(operation())
    } catch (error) {
        operationPromise = Promise.reject(error)
    }

    const observed = {
        settled: false,
        outcome: null,
        promise: null,
    }
    observed.promise = operationPromise.then(
        value => {
            observed.settled = true
            observed.outcome = { status: 'fulfilled', value }
            return observed.outcome
        },
        error => {
            observed.settled = true
            observed.outcome = { status: 'rejected', error }
            return observed.outcome
        },
    )
    return observed
}

function closeServer(server) {
    if (!server || typeof server.close !== 'function') return Promise.resolve()

    return new Promise((resolve, reject) => {
        server.close(error => {
            if (error) reject(error)
            else resolve()
        })
    })
}

function shutdownTimeoutError() {
    const error = new Error('Graceful shutdown exceeded its grace period')
    error.code = 'SHUTDOWN_TIMEOUT'
    return error
}

function installLifecycle({
    process: processObject,
    server,
    getServer,
    runtime,
    health,
    requestTracker,
    waitForInflight,
    graceMs = DEFAULT_GRACE_MS,
    logger,
    forceExit,
    clock = { now: Date.now },
    timers = { setTimeout, clearTimeout },
}) {
    const resolveServer = typeof getServer === 'function' ? getServer : () => server
    const waitForRequests = typeof waitForInflight === 'function'
        ? waitForInflight
        : requestTracker?.waitForInflight?.bind(requestTracker) || (() => Promise.resolve())
    let shutdownPromise = null
    let disposed = false
    let forceExitStarted = false
    const exitProcess = typeof forceExit === 'function'
        ? forceExit
        : code => processObject.exit(code)

    function markFailed() {
        try {
            processObject.exitCode = 1
        } catch (_error) {
            // A restricted process facade must not prevent cleanup.
        }
    }

    function logFailure(error, signal, step) {
        try {
            logger?.error?.({
                event: 'shutdown_failed',
                signal,
                step,
                errorName: error instanceof Error ? error.name : 'Error',
                errorCode: typeof error?.code === 'string' ? error.code : undefined,
            })
        } catch (_error) {
            // Logging must not change shutdown behavior.
        }
    }

    function shutdown(signal = 'manual') {
        if (shutdownPromise !== null) return shutdownPromise

        const deadlineAt = clock.now() + graceMs
        shutdownPromise = (async () => {
            let firstFailure = null
            let firstFailureStep = null

            function recordFailure(error, step) {
                if (firstFailure !== null) return
                firstFailure = error
                firstFailureStep = step
            }

            async function awaitObserved(observed, step) {
                await Promise.resolve()
                if (observed.settled) {
                    if (observed.outcome.status === 'rejected') {
                        recordFailure(observed.outcome.error, step)
                    }
                    return observed.outcome
                }

                const remainingMs = deadlineAt - clock.now()
                if (remainingMs <= 0) {
                    const timeout = shutdownTimeoutError()
                    recordFailure(timeout, step)
                    return { status: 'timeout', error: timeout }
                }

                let timer = null
                const timeoutPromise = new Promise(resolve => {
                    timer = timers.setTimeout(() => {
                        timer = null
                        resolve({ status: 'timeout', error: shutdownTimeoutError() })
                    }, remainingMs)
                })
                const outcome = await Promise.race([observed.promise, timeoutPromise])
                if (timer !== null) timers.clearTimeout(timer)

                if (outcome.status === 'rejected') recordFailure(outcome.error, step)
                if (outcome.status === 'timeout') recordFailure(outcome.error, step)
                return outcome
            }

            async function attempt(step, operation) {
                return awaitObserved(observeOperation(operation), step)
            }

            await attempt('health.startDraining', () => health?.startDraining?.())
            await attempt('runtime.pause', () => runtime?.pause?.())

            const serverClose = observeOperation(async () => {
                const resolvedServer = await Promise.resolve(resolveServer())
                await closeServer(resolvedServer)
            })
            await Promise.resolve()
            if (serverClose.settled && serverClose.outcome.status === 'rejected') {
                recordFailure(serverClose.outcome.error, 'server.close')
            }

            await attempt('waitForInflight', waitForRequests)
            await awaitObserved(serverClose, 'server.close')
            await attempt('runtime.close', () => runtime?.close?.())

            if (firstFailure !== null) {
                markFailed()
                logFailure(firstFailure, signal, firstFailureStep)
                throw firstFailure
            }
        })()
        // Signal-driven shutdown and late-attaching callers must not create a
        // transient unhandled rejection; callers still receive this same promise.
        void shutdownPromise.catch(() => {})

        return shutdownPromise
    }

    function forceExitOnce() {
        if (forceExitStarted) return
        forceExitStarted = true
        try {
            exitProcess(1)
        } catch (_error) {
            // The shutdown rejection is already logged and exitCode is already set.
        }
    }

    function shutdownFromSignal(signal) {
        void shutdown(signal).catch(() => {
            forceExitOnce()
        })
    }

    const signalHandlers = {
        SIGTERM: () => {
            shutdownFromSignal('SIGTERM')
        },
        SIGINT: () => {
            shutdownFromSignal('SIGINT')
        },
    }
    for (const [signal, handler] of Object.entries(signalHandlers)) {
        processObject?.on?.(signal, handler)
    }

    function dispose() {
        if (disposed) return
        disposed = true
        for (const [signal, handler] of Object.entries(signalHandlers)) {
            processObject?.removeListener?.(signal, handler)
        }
    }

    function isShuttingDown() {
        return shutdownPromise !== null
    }

    return { shutdown, dispose, isShuttingDown }
}

module.exports = {
    DEFAULT_GRACE_MS,
    createRequestTracker,
    installLifecycle,
}
