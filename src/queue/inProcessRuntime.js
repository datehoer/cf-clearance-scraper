// In-process runtime used when REDIS_HOST is not configured.
//
// It exposes the same surface as createQueueRuntime (producer.submit,
// start/pause/close/snapshot/isReady) so the HTTP layer and lifecycle code do
// not need to know which execution model is active. Concurrency is bounded by
// BROWSER_LIMIT, preserving the pre-queue behaviour of this service. Native
// cfsolve jobs keep their own bounded slots instead of taking a browser slot.

const getSource = require('../endpoints/getSource')
const awsWafVmSession = require('../endpoints/awsWafVmSession')
const cfsolveSource = require('../endpoints/cfsolveSource')
const solveTurnstileMin = require('../endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../endpoints/solveTurnstile.max')
const wafSession = require('../endpoints/wafSession')
const { createBoundedJobRunner } = require('../module/boundedJobRunner')
const { createCfsolveProducer } = require('../module/cfsolveProducer')
const { createJobExecutor } = require('../module/jobExecutor')

const DEFAULT_ENDPOINTS = Object.freeze({
    getSource,
    awsWafVmSession,
    cfsolveSource,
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
    metrics,
    clock = { now: Date.now },
} = {}) {
    const maxConcurrent = config.browserLimit
    const executor = createJobExecutor({
        browserManager,
        browserTimeoutMs: config.browserTimeoutMs,
        endpoints,
        metrics,
    })
    let active = 0
    let paused = false
    let closed = false

    async function submit(data, { signal, requestId, requestTimeoutMs } = {}) {
        if (closed || paused) throw serviceError('SERVICE_UNAVAILABLE', 503, true)
        if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 499, false)
        if (active >= maxConcurrent) throw serviceError('TOO_MANY_REQUESTS', 429, true)

        active += 1
        try {
            const result = await executor.execute(data, { signal, requestId, requestTimeoutMs })
            if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 499, false)
            return result
        } finally {
            active -= 1
        }
    }

    // The native engine never waits for the browser, so it is admitted by its
    // own runner and only borrows the local executor as its recovery path.
    const requestDeadlineMs = config.timeouts?.requestMs ?? config.browserTimeoutMs ?? 60000
    const sourceDeadlineMs = Math.min(
        requestDeadlineMs,
        config.timeouts?.sourceRequestMs || requestDeadlineMs,
    )
    const cfsolveRunner = createBoundedJobRunner({
        execute: (data, { signal, requestId, timeoutMs }) => executor.execute(data, {
            signal,
            requestId,
            requestTimeoutMs: timeoutMs,
        }),
        concurrency: config.queue?.cfsolveWorkerConcurrency ?? 1,
        maxWaiting: config.queue?.maxWaiting,
        requestTimeoutMs: sourceDeadlineMs,
    })
    const vmRunner = createBoundedJobRunner({
        execute: (data, { signal, requestId, timeoutMs }) => executor.execute(data, {
            signal,
            requestId,
            requestTimeoutMs: timeoutMs,
        }),
        concurrency: config.queue?.vmWorkerConcurrency ?? 2,
        maxWaiting: config.queue?.maxWaiting,
        requestTimeoutMs: config.browserTimeoutMs,
    })
    const cfsolveProducer = createCfsolveProducer({
        nativeProducer: cfsolveRunner,
        browserProducer: { submit },
        requestDeadlineMs: sourceDeadlineMs,
        clock,
        logger,
    })
    const producer = {
        submit(data, options) {
            if (data?.mode === 'source' && data?.engine === 'cfsolve') {
                return cfsolveProducer.submit(data, options)
            }
            if (data?.mode === 'waf-session' && data?.engine === 'vm') {
                return vmRunner.submit(data, options)
            }
            return submit(data, options)
        },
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
        producer,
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
