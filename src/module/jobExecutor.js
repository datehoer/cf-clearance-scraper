const { limitRequestTimeout } = require('./requestTimeout')

const MODE_DISPATCH = Object.freeze({
    source: Object.freeze({
        endpoint: 'getSource',
        formatResult: source => ({ source, code: 200 }),
    }),
    'turnstile-min': Object.freeze({
        endpoint: 'solveTurnstileMin',
        formatResult: token => ({ token, code: 200 }),
    }),
    'turnstile-max': Object.freeze({
        endpoint: 'solveTurnstileMax',
        formatResult: token => ({ token, code: 200 }),
    }),
    'waf-session': Object.freeze({
        endpoint: 'wafSession',
        formatResult: ({ cookies, headers }) => ({ cookies, headers, code: 200 }),
    }),
})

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

function createJobExecutor({ browserManager, browserTimeoutMs, endpoints }) {
    async function execute(jobData, { signal, requestTimeoutMs } = {}) {
        const mode = jobData?.mode
        const dispatch = typeof mode === 'string' && Object.hasOwn(MODE_DISPATCH, mode)
            ? MODE_DISPATCH[mode]
            : undefined
        if (!dispatch) throw unsupportedModeError(mode)

        try {
            const browser = browserManager.getBrowser()
            const result = await endpoints[dispatch.endpoint](jobData, {
                browser,
                signal,
                timeoutMs: limitRequestTimeout(browserTimeoutMs, requestTimeoutMs),
            })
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
