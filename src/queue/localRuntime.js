// Single-process runtime used when the distributed queue is disabled.
//
// It mirrors createQueueRuntime's surface (producer.submit,
// start/pause/close/isReady/snapshot) so the HTTP layer, health probes and the
// shutdown lifecycle never need to know which execution model is active.
// Differences from the queue runtime: no Redis, no cross-replica fairness, no
// queue retries — browser work is bounded by BROWSER_LIMIT and every native
// engine keeps its own bounded slots.

const getSource = require('../endpoints/getSource')
const solveTurnstileMin = require('../endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../endpoints/solveTurnstile.max')
const wafSession = require('../endpoints/wafSession')
const awsWafVmSession = require('../endpoints/awsWafVmSession')
const cfsolveSource = require('../endpoints/cfsolveSource')
const { connectBrowser: defaultConnect } = require('../module/browserConnection')
const { createCfsolveProducer } = require('../module/cfsolveProducer')
const { buildBrowserLaunchOptions } = require('../module/browserLaunchOptions')
const { createBrowserManager } = require('../module/browserManager')
const { createJobExecutor } = require('../module/jobExecutor')
const { createVmJobRunner } = require('../module/vmJobRunner')

const DEFAULT_BROWSER_RETRY_DELAY_MS = 3000
const DEFAULT_CANCEL_POLL_MS = 250
const NOOP_LOGGER = Object.freeze({ error() {} })
const NOOP_METRICS = Object.freeze({})

const defaultEndpoints = Object.freeze({
    getSource,
    solveTurnstileMin,
    solveTurnstileMax,
    wafSession,
    awsWafVmSession,
    cfsolveSource,
})

function serviceError(message, { code, statusCode, retryable }) {
    return Object.assign(new Error(message), { code, statusCode, retryable })
}

function createLocalRuntime({
    config,
    connect = defaultConnect,
    launchOptions = buildBrowserLaunchOptions(process.env),
    browserRetryDelayMs = DEFAULT_BROWSER_RETRY_DELAY_MS,
    endpoints = defaultEndpoints,
    clock = { now: Date.now },
    logger = NOOP_LOGGER,
    metrics = NOOP_METRICS,
    factories = {},
} = {}) {
    const {
        createBrowserManager: buildBrowserManager = createBrowserManager,
        createJobExecutor: buildExecutor = createJobExecutor,
        createVmJobRunner: buildRunner = createVmJobRunner,
        createCfsolveProducer: buildCfsolveProducer = createCfsolveProducer,
    } = factories

    const browserManager = buildBrowserManager({
        connect,
        launchOptions,
        retryDelayMs: browserRetryDelayMs,
        recycleMaxJobs: config.browser?.recycleMaxJobs,
        recycleHeapUsedBytes: config.browser?.recycleHeapUsedBytes,
        recycleDrainTimeoutMs: config.timeouts?.browserCleanupMs,
        logger,
        metrics,
    })
    const executor = buildExecutor({
        browserManager,
        browserTimeoutMs: config.timeouts.browserMs,
        browserCleanupTimeoutMs: config.timeouts.browserCleanupMs,
        metrics,
        logger,
        endpoints,
    })

    const requestDeadlineMs = config.timeouts?.requestMs ?? config.timeouts?.browserMs ?? 60000
    const sourceDeadlineMs = Math.min(
        requestDeadlineMs,
        config.timeouts?.sourceRequestMs || requestDeadlineMs,
    )
    const nativeRunner = (concurrency, deadlineMs) => buildRunner({
        execute: (data, lifecycle) => executor.execute(data, {
            signal: lifecycle.signal,
            requestId: data?.requestId,
            jobId: data?.requestId,
            attempt: 1,
            timeoutMs: lifecycle.timeoutMs,
        }),
        concurrency,
        maxWaiting: config.queue?.maxWaiting,
        requestTimeoutMs: deadlineMs,
    })

    // Native engines keep their own slots; only browser work competes for
    // BROWSER_LIMIT.
    const vmRunner = nativeRunner(config.queue?.vmWorkerConcurrency ?? 2, config.timeouts?.browserMs)
    const cfsolveRunner = nativeRunner(config.queue?.cfsolveWorkerConcurrency ?? 1, sourceDeadlineMs)

    let active = 0
    let paused = false
    let closed = false
    let closing = null

    function browserCapacityError() {
        return serviceError('Too many concurrent requests', {
            code: 'QUEUE_FULL', statusCode: 429, retryable: true,
        })
    }

    async function submitBrowser(data, options = {}) {
        if (closed || paused) {
            throw serviceError('Service is not accepting requests', {
                code: 'REDIS_UNAVAILABLE', statusCode: 503, retryable: true,
            })
        }
        if (options.signal?.aborted) {
            throw serviceError('The request was aborted by the client', {
                code: 'REQUEST_ABORTED', statusCode: 499, retryable: false,
            })
        }
        if (active >= config.browser.limit) throw browserCapacityError()

        active += 1
        const startedAt = clock.now()
        try {
            const budget = Math.min(
                requestDeadlineMs,
                options.requestTimeoutMs ?? requestDeadlineMs,
            )
            return await executor.execute(data, {
                signal: options.signal,
                requestId: options.requestId,
                jobId: options.requestId,
                attempt: 1,
                timeoutMs: Math.min(config.timeouts.browserMs, budget),
            })
        } finally {
            active -= 1
            try {
                metrics?.observeRemainingBudget?.({
                    mode: data?.mode,
                    attempt: 1,
                    remainingBudgetMs: Math.max(0, requestDeadlineMs - (clock.now() - startedAt)),
                })
            } catch (_error) {
                // Metrics must not change request handling.
            }
        }
    }

    const cfsolveProducer = buildCfsolveProducer({
        nativeProducer: cfsolveRunner,
        browserProducer: { submit: submitBrowser },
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
            return submitBrowser(data, options)
        },
    }

    async function start() {
        await browserManager.start()
    }

    async function pause() {
        paused = true
    }

    function isReady() {
        return !paused && !closed && safeBoolean(() => browserManager.isReady())
    }

    function snapshot() {
        const browserReady = safeBoolean(() => browserManager.isReady())
        return {
            ready: isReady(),
            started: browserReady,
            browserReady,
            queueReady: true,
            queueEventsReady: true,
            workerReady: true,
            redis: { connected: true, accepting: !closed && !paused },
            activeRequests: active,
        }
    }

    function close() {
        if (closing !== null) return closing
        closed = true
        paused = true
        closing = Promise.resolve()
            .then(() => browserManager.close())
            .catch(() => {})
        return closing
    }

    return {
        producer,
        browserManager,
        start,
        pause,
        close,
        isReady,
        snapshot,
    }
}

function safeBoolean(operation) {
    try {
        return operation() === true
    } catch (_error) {
        return false
    }
}

module.exports = {
    DEFAULT_CANCEL_POLL_MS,
    createLocalRuntime,
}
