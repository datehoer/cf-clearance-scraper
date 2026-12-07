// Public diagnostics are enums and numbers, never native messages, HTML or credentials.
const FAILURES = Object.freeze({
    CFSOLVE_TIMEOUT: ['The cfsolve request timed out', 504, true, 'timeout'],
    CFSOLVE_NETWORK: ['The cfsolve request failed', 500, true, 'network'],
    CFSOLVE_BLOCKED: ['The target blocked the cfsolve navigation', 500, true, 'blocked'],
    CFSOLVE_REJECTED: ['Cloudflare rejected the cfsolve answers', 500, true, 'rejected'],
    CFSOLVE_UNSUPPORTED: ['The cfsolve solver cannot handle this challenge', 500, false, 'unsupported'],
    CFSOLVE_CHALLENGED: ['The cfsolve navigation returned another challenge', 500, true, 'challenged'],
    CFSOLVE_NOT_CHALLENGED: ['The cfsolve navigation had no challenge to solve', 500, true, 'not_challenged'],
    CFSOLVE_SINK: ['The cfsolve diagnostic sink failed', 500, false, 'sink'],
    CFSOLVE_CHALLENGE_FAILED: ['The Cloudflare challenge was not cleared', 500, false, 'challenge_failed'],
    CFSOLVE_CHALLENGE_REMAINED: ['The response still contains a Cloudflare challenge', 500, true, 'challenge_remained'],
    CFSOLVE_CONFIG: ['The cfsolve profile is unavailable', 503, false, 'config'],
    CFSOLVE_REDIRECT: ['The cfsolve redirect target is not a credential-free HTTPS URL', 500, false, 'redirect'],
    CFSOLVE_CAPACITY: ['The cfsolve request queue is full', 429, true, 'capacity'],
    CFSOLVE_OUTPUT_TOO_LARGE: ['The cfsolve output is too large', 500, false, 'output_limit'],
    CFSOLVE_PROCESS_FAILED: ['The cfsolve process did not return a valid response', 500, false, 'process'],
    CFSOLVE_INVALID_RESULT: ['The cfsolve response is invalid', 500, false, 'invalid_result'],
    CFSOLVE_FAILED: ['The cfsolve solver failed', 500, false, 'unknown'],
})
const STAGES = new Set(['input', 'profile', 'navigation', 'solve', 'initial', 'probes',
    'interaction', 'orchestrator', 'clearance', 'final_navigation', 'final_validation',
    'execution', 'queue', 'output', 'native_deadline', 'request_deadline'])
const SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGILL', 'SIGKILL', 'SIGSEGV', 'SIGTERM'])

function cfsolveDetails(code, input = {}) {
    if (typeof code !== 'string' || !Object.hasOwn(FAILURES, code)) return undefined
    const details = { kind: FAILURES[code][3] }
    if (STAGES.has(input?.stage)) details.stage = input.stage
    if (Number.isInteger(input?.upstreamStatus) && input.upstreamStatus >= 100 && input.upstreamStatus <= 599) {
        details.upstreamStatus = input.upstreamStatus
    }
    if (Number.isInteger(input?.exitCode) && input.exitCode >= 0 && input.exitCode <= 255) details.exitCode = input.exitCode
    if (SIGNALS.has(input?.signal)) details.signal = input.signal
    return details
}

function cfsolveError(code, details) {
    if (typeof code !== 'string' || !Object.hasOwn(FAILURES, code)) code = 'CFSOLVE_FAILED'
    const [message, statusCode, retryable] = FAILURES[code]
    return Object.assign(new Error(message), { code, statusCode, retryable,
        errorDetails: cfsolveDetails(code, details) })
}

function publicCfsolveError(error) {
    let code = error?.code
    let details = error?.errorDetails
    if (code === 'REQUEST_TIMEOUT') { code = 'CFSOLVE_TIMEOUT'; details = { stage: 'native_deadline' } }
    if (code === 'QUEUE_FULL') { code = 'CFSOLVE_CAPACITY'; details = { stage: 'queue' } }
    const safe = cfsolveError(code, details)
    return { errorCode: safe.code, message: safe.message, retryable: safe.retryable,
        errorDetails: safe.errorDetails }
}

function publicCfsolveFallback(value) {
    if (value?.from !== 'cfsolve' || !value.error) return undefined
    return { from: 'cfsolve', to: 'browser', attempted: value.attempted === true,
        error: publicCfsolveError({ code: value.error.errorCode, errorDetails: value.error.errorDetails }) }
}

module.exports = { cfsolveError, cfsolveDetails, publicCfsolveError, publicCfsolveFallback }
