// In-process runtime used when REDIS_HOST is not configured.
//
// It exposes the same surface as createQueueRuntime (producer.submit,
// start/pause/close/snapshot/isReady) so the HTTP layer and lifecycle code do
// not need to know which execution model is active. Concurrency is bounded by
// BROWSER_LIMIT, preserving the pre-queue behaviour of this service.

const getSource = require('../endpoints/getSource')
const solveTurnstileMin = require('../endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../endpoints/solveTurnstile.max')
const wafSession = require('../endpoints/wafSession')
const { createJobExecutor } = require('../module/jobExecutor')

const DEFAULT_ENDPOINTS = Object.freeze({
    getSource,
    solveTurnstileMin,
    solveTurnstileMax,
    wafSession,
})

function serviceError(code, statusCode, retryable) {
    return Object.assign(new Error(code), { code, statusCode, retryable })
}

function createLocalRuntime({
    config,
    browserManager,
    endpoints = DEFAULT_ENDPOINTS,
    logger,
} = {}) {
    const maxConcurrent = config.browserLimit
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: config.browserTimeoutMs,
        endpoints,
    })
    let active = 0
    let paused = false
    let closed = false

    async function submit(data, { signal, requestTimeoutMs } = {}) {
        if (closed || paused) throw serviceError('SERVICE_UNAVAILABLE', 503, true)
        if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 499, false)
        if (active >= maxConcurrent) throw serviceError('TOO_MANY_REQUESTS', 429, true)

        active += 1
        try {
            const result = await executor.execute(data, { signal, requestTimeoutMs })
            if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 499, false)
            return result
        } finally {
            active -= 1
        }
    }

    async function start() {
        await browserManager.start()
    }

    async function pause() {
        paused = true
    }

    async function close() {
        closed = true
        await browserManager.close()
    }

    function isReady() {
        return !paused && !closed && browserManager.isReady()
    }

    function snapshot() {
        const browserReady = browserManager.isReady()
        return {
            started: browserReady,
            ready: isReady(),
            browserReady,
            queueReady: true,
            queueEventsReady: true,
            workerReady: true,
            redis: { connected: true, accepting: true },
            activeRequests: active,
        }
    }

    return {
        producer: { submit },
        start,
        pause,
        close,
        isReady,
        snapshot,
        browserManager,
        logger,
    }
}

module.exports = {
    DEFAULT_ENDPOINTS,
    createLocalRuntime,
}
