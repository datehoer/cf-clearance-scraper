const { allowedTarget } = require('../endpoints/cfsolveSource')
const { cfsolveError, publicCfsolveError } = require('./cfsolveErrors')

// The native runner and existing distributed browser producer own their own slots.
// This composition owns only the shared caller deadline and recovery provenance.
function createCfsolveProducer({ nativeProducer, browserProducer, requestDeadlineMs,
    clock = { now: Date.now }, logger }) {
    function log(event, options, native, outcome) {
        try {
            logger?.info?.({ event, requestId: options.requestId, mode: 'source',
                errorCode: native.errorCode, ...native.errorDetails, outcome })
        } catch {} // Diagnostics must not prevent recovery.
    }
    async function submit(data, options = {}) {
        const budget = Math.min(requestDeadlineMs, options.requestTimeoutMs ?? requestDeadlineMs)
        const deadline = clock.now() + budget
        try {
            // Reserve half the end-to-end budget for queued browser recovery.
            return await nativeProducer.submit(data, { ...options,
                requestTimeoutMs: Math.max(1, Math.floor(budget / 2)) })
        } catch (error) {
            if (options.signal?.aborted || error?.code === 'REQUEST_ABORTED'
                || error?.code === 'CFSOLVE_REDIRECT' || !allowedTarget(data.url)) throw error
            const native = publicCfsolveError(error)
            const remaining = Math.floor(deadline - clock.now())
            const fallback = { from: 'cfsolve', to: 'browser', attempted: remaining > 0, error: native }
            if (remaining <= 0) {
                throw Object.assign(cfsolveError('CFSOLVE_TIMEOUT', { stage: 'request_deadline' }), { fallback })
            }
            log('cfsolve_fallback_started', options, native)
            const { engine: _engine, ...browserData } = data
            try {
                const result = await browserProducer.submit(browserData, { ...options, requestTimeoutMs: remaining })
                // The browser path may or may not report where it finally landed.
                // Validate the redirect target whenever it does, so a recovery can
                // never hand back a non-HTTPS or credential-bearing final URL.
                if (typeof result?.finalUrl === 'string' && !allowedTarget(result.finalUrl)) {
                    throw cfsolveError('CFSOLVE_REDIRECT', { stage: 'final_validation' })
                }
                log('cfsolve_fallback_finished', options, native, 'success')
                return { ...result, engine_used: 'browser', fallback }
            } catch (browserError) {
                log('cfsolve_fallback_finished', options, native, 'failure')
                throw Object.assign(browserError instanceof Error ? browserError : new Error('Browser fallback failed'), { fallback })
            }
        }
    }
    return { submit }
}

module.exports = { createCfsolveProducer }
