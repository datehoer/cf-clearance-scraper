const MODE_DISPATCH = Object.freeze({
    source: Object.freeze({
        endpoint: 'getSource',
        requiresBrowser: true,
        formatResult: result => result,
    }),
    'turnstile-min': Object.freeze({
        endpoint: 'solveTurnstileMin',
        requiresBrowser: true,
        formatResult: token => ({ token, code: 200 }),
    }),
    'turnstile-max': Object.freeze({
        endpoint: 'solveTurnstileMax',
        requiresBrowser: true,
        formatResult: token => ({ token, code: 200 }),
    }),
    'waf-session': Object.freeze({
        endpoint: 'wafSession',
        requiresBrowser: true,
        formatResult: ({ cookies, headers }) => ({
            cookies, headers, engine_used: 'browser', code: 200,
        }),
    }),
})

const AWS_WAF_VM_DISPATCH = Object.freeze({
    endpoint: 'awsWafVmSession',
    requiresBrowser: false,
    formatResult: ({ cookies, headers }) => ({
        cookies, headers, engine_used: 'vm', code: 200,
    }),
})

const CFSOLVE_SOURCE_DISPATCH = Object.freeze({
    endpoint: 'cfsolveSource',
    requiresBrowser: false,
    formatResult: result => ({ ...result, engine_used: 'cfsolve' }),
})

function resolveDispatch(jobData) {
    if (jobData?.mode === 'source' && jobData?.engine === 'cfsolve') {
        return CFSOLVE_SOURCE_DISPATCH
    }
    if (jobData?.mode === 'waf-session' && jobData?.engine === 'vm') {
        return AWS_WAF_VM_DISPATCH
    }
    const mode = jobData?.mode
    return typeof mode === 'string' && Object.hasOwn(MODE_DISPATCH, mode)
        ? MODE_DISPATCH[mode]
        : undefined
}

function serviceError(message, { code, statusCode, retryable, cause } = {}) {
    const error = cause === undefined
        ? new Error(message)
        : new Error(message, { cause })
    error.code = code
    error.statusCode = statusCode
    error.retryable = retryable
    return error
}

function isClassifiedError(error) {
    return error instanceof Error
        && typeof error.code === 'string'
        && Number.isInteger(error.statusCode)
        && typeof error.retryable === 'boolean'
}

function normalizeKnownError(error) {
    if (!(error instanceof Error)
        || !Object.hasOwn(error, 'code')
        || error.code !== 'BROWSER_NOT_READY'
        || Object.hasOwn(error, 'statusCode')
        || Object.hasOwn(error, 'retryable')) {
        return null
    }

    error.statusCode = 503
    error.retryable = true
    return error
}

function unsupportedModeError(mode) {
    const message = typeof mode === 'string'
        ? `Unsupported job mode: ${mode}`
        : 'Unsupported job mode'
    return serviceError(message, {
        code: 'UNSUPPORTED_JOB_MODE',
        statusCode: 400,
        retryable: false,
    })
}

function unknownExecutionError(cause) {
    return serviceError('Browser job execution failed', {
        code: 'JOB_EXECUTION_FAILED',
        statusCode: 500,
        retryable: false,
        cause,
    })
}

function browserNotReadyError(cause) {
    return serviceError('Browser is not ready', {
        code: 'BROWSER_NOT_READY',
        statusCode: 503,
        retryable: true,
        cause,
    })
}

function isBrowserUnavailable(capturedBrowser, browserManager) {
    try {
        if (capturedBrowser?.isConnected?.() === false) return true
    } catch {
        // Fall back to manager readiness when the browser handle cannot be inspected.
    }

    try {
        return browserManager.isReady() === false
    } catch {
        return false
    }
}

function createJobExecutor({
    browserManager,
    browserTimeoutMs,
    browserCleanupTimeoutMs,
    metrics,
    logger,
    endpoints,
}) {
    async function execute(jobData, { signal, requestId, jobId, attempt, timeoutMs } = {}) {
        const dispatch = resolveDispatch(jobData)
        if (!dispatch) throw unsupportedModeError(jobData?.mode)

        let capturedBrowser
        let browserAcquired = false
        try {
            const lifecycle = {
                signal,
                timeoutMs: dispatch === CFSOLVE_SOURCE_DISPATCH ? timeoutMs : browserTimeoutMs,
            }
            if (metrics !== undefined) lifecycle.metrics = metrics
            if (dispatch.requiresBrowser && ['source', 'turnstile-min', 'turnstile-max'].includes(jobData.mode) && (logger || metrics)) {
                let recorded = false
                lifecycle.onDiagnostics = diagnostics => {
                    if (recorded) return
                    recorded = true
                    try {
                        metrics?.observeTokenExecution?.({ ...diagnostics, mode: jobData.mode, attempt })
                    } catch (_error) {} // Diagnostics must not affect execution or the log.
                    try {
                        logger?.info?.({
                            ...diagnostics,
                            event: jobData.mode === 'source' ? 'source_navigation_finished' : 'token_execution_finished',
                            url: jobData.url,
                            requestId,
                            jobId,
                            attempt,
                            mode: jobData.mode,
                            outcome: diagnostics.errorCode || (jobData.mode !== 'source'
                                && diagnostics.stage !== 'completed') ? 'failure' : 'success',
                        })
                    } catch (_error) {}
                }
            }
            if (dispatch.requiresBrowser) {
                capturedBrowser = browserManager.getBrowser()
                browserAcquired = true
                lifecycle.browser = capturedBrowser
                if (Number.isFinite(browserCleanupTimeoutMs)) {
                    lifecycle.cleanupTimeoutMs = browserCleanupTimeoutMs
                }
                if (metrics !== undefined) lifecycle.metrics = metrics
                if (typeof browserManager.trackPendingOperation === 'function') {
                    lifecycle.onOperationDetached = pendingOperation => {
                        browserManager.trackPendingOperation(pendingOperation)
                    }
                }
                if (typeof browserManager.requestRecycle === 'function') {
                    lifecycle.onCleanupTimeout = (_resource, pendingOperation) => {
                        browserManager.requestRecycle('cleanup_timeout', pendingOperation)
                    }
                }
            }
            const result = await endpoints[dispatch.endpoint](jobData, lifecycle)
            return dispatch.formatResult(result)
        } catch (error) {
            if (isClassifiedError(error)) throw error
            const knownError = normalizeKnownError(error)
            if (knownError) throw knownError
            if (browserAcquired && isBrowserUnavailable(capturedBrowser, browserManager)) {
                throw browserNotReadyError(error)
            }
            throw unknownExecutionError(error)
        }
    }

    return { execute }
}

module.exports = {
    createJobExecutor,
}
