const { limitRequestTimeout } = require('./requestTimeout')

const MODE_DISPATCH = Object.freeze({
    source: Object.freeze({
        endpoint: 'getSource',
        requiresBrowser: true,
        formatResult: source => ({ source, code: 200 }),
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
        formatResult: ({ cookies, headers }) => ({ cookies, headers, code: 200 }),
    }),
})

// The native source engine fetches HTML without a browser, so it must not
// acquire, or wait for, the shared browser. Its own deadline already covers
// the caller's budget.
const CFSOLVE_SOURCE_DISPATCH = Object.freeze({
    endpoint: 'cfsolveSource',
    requiresBrowser: false,
    formatResult: result => ({ ...result, engine_used: 'cfsolve' }),
})

// The AWS WAF engine solves the challenge in a short-lived child process, so it
// needs neither the browser nor browser readiness.
const AWS_WAF_VM_DISPATCH = Object.freeze({
    endpoint: 'awsWafVmSession',
    requiresBrowser: false,
    formatResult: ({ cookies, headers }) => ({
        cookies, headers, engine_used: 'vm', code: 200,
    }),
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

function createJobExecutor({ browserManager, browserTimeoutMs, endpoints, metrics }) {
    async function execute(jobData, { signal, requestId, requestTimeoutMs } = {}) {
        const dispatch = resolveDispatch(jobData)
        if (!dispatch) throw unsupportedModeError(jobData?.mode)

        try {
            const options = {
                signal,
                timeoutMs: dispatch.requiresBrowser
                    ? limitRequestTimeout(browserTimeoutMs, requestTimeoutMs)
                    : requestTimeoutMs,
            }
            if (dispatch.requiresBrowser) options.browser = browserManager.getBrowser()
            if (requestId !== undefined) options.requestId = requestId
            if (metrics !== undefined) options.metrics = metrics
            const result = await endpoints[dispatch.endpoint](jobData, options)
            return dispatch.formatResult(result)
        } catch (error) {
            if (isClassifiedError(error)) throw error
            const knownError = normalizeKnownError(error)
            if (knownError) throw knownError
            throw unknownExecutionError(error)
        }
    }

    return { execute }
}

module.exports = {
    createJobExecutor,
}
