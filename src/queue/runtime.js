const IORedis = require('ioredis')
const {
    Queue: BullQueue,
    QueueEvents: BullQueueEvents,
    Worker: BullWorker,
} = require('bullmq')
const { connectBrowser: defaultConnect } = require('../module/browserConnection')

const getSource = require('../endpoints/getSource')
const solveTurnstileMin = require('../endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../endpoints/solveTurnstile.max')
const wafSession = require('../endpoints/wafSession')
const awsWafVmSession = require('../endpoints/awsWafVmSession')
const cfsolveSource = require('../endpoints/cfsolveSource')
const { createCfsolveProducer } = require('../module/cfsolveProducer')
const { buildBrowserLaunchOptions } = require('../module/browserLaunchOptions')
const { createBrowserManager } = require('../module/browserManager')
const { createJobExecutor } = require('../module/jobExecutor')
const { createVmJobRunner } = require('../module/vmJobRunner')
const { createJobProducer } = require('./jobProducer')
const { createFairWorker } = require('./fairWorker')
const { createJobProcessor } = require('./jobWorker')
const { createPayloadCodec } = require('./payloadCodec')
const { createRedisHealth } = require('./redisHealth')
const { createResultStore } = require('./resultStore')

const DEFAULT_BROWSER_RETRY_DELAY_MS = 3000
// Keep active cancellation responsive without adding a tight Redis polling loop.
const DEFAULT_CANCEL_POLL_MS = 250
const REDIS_HEALTH_POLL_INTERVAL_MS = 5000
const MIN_PRODUCER_QUEUE_MAX_LISTENERS = 32
const LISTENERS_PER_WAITING_ADMISSION = 2
const NOOP_LOGGER = Object.freeze({ error() {} })
const NOOP_METRICS = Object.freeze({})
const SAFE_HEALTH_FIELDS = Object.freeze([
    'connected',
    'accepting',
    'usedMemoryBytes',
    'maxMemoryBytes',
    'maxMemoryPolicy',
    'utilizationPercent',
])

const defaultEndpoints = Object.freeze({
    getSource,
    solveTurnstileMin,
    solveTurnstileMax,
    wafSession,
    awsWafVmSession,
    cfsolveSource,
})

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function createSafeErrorLogger(logger, config) {
    const encryptionKey = Buffer.isBuffer(config.encryptionKey)
        ? config.encryptionKey
        : null
    const sensitiveValues = [
        config.redis?.host,
        encryptionKey?.toString('base64'),
        encryptionKey?.toString('hex'),
    ].filter(value => typeof value === 'string' && value.length > 0)

    return function logError(component, error) {
        let message = error instanceof Error
            ? error.message
            : 'Unknown runtime error'

        message = String(message)
            .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, '[redacted-url]')
            .replace(/\b(password|token|key|payload)\s*[=:]\s*\S+/giu, '$1=[redacted]')

        for (const sensitiveValue of sensitiveValues) {
            message = message.replace(
                new RegExp(escapeRegExp(sensitiveValue), 'gu'),
                '[redacted]',
            )
        }

        try {
            logger.error({
                component,
                errorName: error instanceof Error ? error.name : 'Error',
                message: message.slice(0, 500),
            })
        } catch (_error) {
            // Logging must not change queue lifecycle behavior.
        }
    }
}

function safeBoolean(operation) {
    try {
        return Boolean(operation())
    } catch (_error) {
        return false
    }
}

function safeRedisSnapshot(redisHealth) {
    let snapshot
    try {
        snapshot = redisHealth.snapshot()
    } catch (_error) {
        snapshot = { connected: false, accepting: false }
    }

    const safeSnapshot = {}
    for (const field of SAFE_HEALTH_FIELDS) {
        if (Object.hasOwn(snapshot, field)) safeSnapshot[field] = snapshot[field]
    }
    return safeSnapshot
}

function configureProducerQueueMaxListeners(queue, maxWaiting) {
    if (typeof queue?.getMaxListeners !== 'function'
        || typeof queue?.setMaxListeners !== 'function') return

    const existing = queue.getMaxListeners()
    const finiteExisting = Number.isFinite(existing) && existing > 0 ? existing : 0
    queue.setMaxListeners(Math.max(
        finiteExisting,
        MIN_PRODUCER_QUEUE_MAX_LISTENERS,
        maxWaiting * LISTENERS_PER_WAITING_ADMISSION,
    ))
}

function assembleRuntimeComponents({
    config,
    Redis,
    Queue,
    QueueEvents,
    Worker,
    connect,
    launchOptions,
    browserRetryDelayMs,
    endpoints,
    clock,
    cancelPollMs,
    logger,
    metrics,
    onUnrecoverableRecycle,
    factories,
}) {
    const producerRedis = new Redis({
        host: config.redis.host,
        port: config.redis.port,
        db: config.redis.db,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
    })
    const workerRedis = new Redis({
        host: config.redis.host,
        port: config.redis.port,
        db: config.redis.db,
        maxRetriesPerRequest: null,
    })

    const codec = factories.createPayloadCodec({
        key: config.encryptionKey,
        maxResultBytes: config.result.maxBytes,
    })
    const resultStore = factories.createResultStore({
        redis: producerRedis,
        codec,
        prefix: config.queue.prefix,
        ttlSeconds: config.result.ttlSeconds,
        metrics,
    })
    const redisHealth = factories.createRedisHealth({
        redis: producerRedis,
        rejectPercent: config.redis.rejectPercent,
        pollIntervalMs: REDIS_HEALTH_POLL_INTERVAL_MS,
        logger,
        metrics,
    })
    const browserManager = factories.createBrowserManager({
        connect,
        launchOptions,
        retryDelayMs: browserRetryDelayMs,
        recycleMaxJobs: config.browser?.recycleMaxJobs,
        recycleHeapUsedBytes: config.browser?.recycleHeapUsedBytes,
        recycleDrainTimeoutMs: config.timeouts.browserCleanupMs,
        onUnrecoverableRecycle,
        logger,
        metrics,
    })
    const executor = factories.createJobExecutor({
        browserManager,
        browserTimeoutMs: config.timeouts.browserMs,
        browserCleanupTimeoutMs: config.timeouts.browserCleanupMs,
        metrics,
        logger,
        endpoints,
    })
    const processor = factories.createJobProcessor({
        codec,
        executor,
        resultStore,
        redis: workerRedis,
        prefix: config.queue.prefix,
        clock,
        cancelPollMs,
        browserTimeoutMs: config.timeouts.browserMs,
        browserCleanupTimeoutMs: config.timeouts.browserCleanupMs,
        backoffMs: config.queue.backoffMs,
        logger,
        metrics,
    })

    // Keep the original queue for token jobs and draining jobs from older Pods.
    const names = { token: config.queue.name, source: `${config.queue.name}-source` }
    const queues = {}
    const queueEvents = {}
    for (const [group, name] of Object.entries(names)) {
        queues[group] = new Queue(name, { connection: producerRedis, prefix: config.queue.prefix })
        configureProducerQueueMaxListeners(queues[group], config.queue.maxWaiting)
        queueEvents[group] = new QueueEvents(name, {
            connection: workerRedis, prefix: config.queue.prefix, autorun: false,
            blockingTimeout: 1000,
        })
    }
    const worker = factories.createFairWorker({
        Worker, names, connection: workerRedis, prefix: config.queue.prefix, processor, queueEvents,
        concurrency: config.queue.workerConcurrency, sourceReservedSlots: config.queue.sourceReservedSlots,
    })
    const getWaitingCount = async () => {
        const counts = await Promise.all(Object.values(queues).map(queue => queue.getWaitingCount()))
        return counts.reduce((total, count) => total + count, 0)
    }
    const queueProducers = Object.fromEntries(Object.keys(names).map(group => [group, factories.createJobProducer({
        queue: queues[group],
        queueEvents: queueEvents[group],
        getWaitingCount,
        redis: producerRedis,
        redisHealth,
        codec,
        resultStore,
        prefix: config.queue.prefix,
        maxWaiting: config.queue.maxWaiting,
        queueWaitTimeoutMs: config.timeouts.queueWaitMs,
        requestDeadlineMs: config.timeouts.requestMs,
        sourceRequestDeadlineMs: config.timeouts.sourceRequestMs,
        sourceQueueWaitTimeoutMs: config.timeouts.sourceQueueWaitMs,
        attempts: config.queue.attempts,
        backoffMs: config.queue.backoffMs,
        clock,
        logger,
    })]))
    const vmJobRunner = factories.createVmJobRunner({
        execute: (data, lifecycle) => executor.execute(data, lifecycle),
        concurrency: config.queue.vmWorkerConcurrency,
        maxWaiting: config.queue.maxWaiting,
        requestTimeoutMs: config.timeouts.requestMs,
    })
    const cfsolveJobRunner = factories.createVmJobRunner({
        execute: (data, lifecycle) => executor.execute(data, lifecycle),
        concurrency: config.queue.cfsolveWorkerConcurrency,
        maxWaiting: config.queue.maxWaiting,
        requestTimeoutMs: Math.min(config.timeouts.requestMs,
            config.timeouts.sourceRequestMs || config.timeouts.requestMs),
    })
    const cfsolveProducer = createCfsolveProducer({
        nativeProducer: cfsolveJobRunner,
        browserProducer: queueProducers.source,
        requestDeadlineMs: Math.min(config.timeouts.requestMs,
            config.timeouts.sourceRequestMs || config.timeouts.requestMs),
        clock, logger,
    })
    const producer = {
        submit(data, options) {
            if (data?.mode === 'source' && data?.engine === 'cfsolve') {
                return cfsolveProducer.submit(data, options)
            }
            if (data?.mode === 'waf-session' && data?.engine === 'vm') {
                return vmJobRunner.submit(data, options)
            }
            return queueProducers[data?.mode === 'source' ? 'source' : 'token'].submit(data, options)
        },
    }

    return {
        producerRedis,
        workerRedis,
        queues,
        queueEvents,
        worker,
        producer,
        redisHealth,
        browserManager,
    }
}

function bindMetricsCollector({ metrics, queues, worker, redisHealth, browserManager, clock }) {
    if (typeof metrics?.bindCollector !== 'function') return

    try {
        metrics.bindCollector(async () => {
            const classes = Object.fromEntries(await Promise.all(Object.entries(queues).map(async ([group, queue]) => {
                const [waitingJobs, delayedJobs, oldestJobs] = await Promise.all([
                    queue.getWaitingCount(), queue.getDelayedCount(), queue.getWaiting(0, 0),
                ])
                const oldestTimestamp = Number(oldestJobs?.[0]?.timestamp)
                return [group, { waitingJobs, delayedJobs, oldestWaitSeconds: Number.isFinite(oldestTimestamp)
                    ? Math.max(0, clock.now() - oldestTimestamp) / 1000 : 0 }]
            })))
            const browser = typeof browserManager.snapshot === 'function'
                ? await browserManager.snapshot()
                : { browserReady: safeBoolean(() => browserManager.isReady()) }
            const redis = safeRedisSnapshot(redisHealth)
            return {
                waitingJobs: classes.token.waitingJobs + classes.source.waitingJobs,
                delayedJobs: classes.token.delayedJobs + classes.source.delayedJobs,
                oldestWaitSeconds: Math.max(classes.token.oldestWaitSeconds, classes.source.oldestWaitSeconds),
                queueClasses: classes,
                activeClasses: worker.snapshot(),
                ...browser,
                redisMemoryRatio: Number.isFinite(redis.utilizationPercent) ? redis.utilizationPercent / 100 : 0,
            }
        })
    } catch (_error) {
        // Scrape-time metrics are optional and cannot prevent runtime assembly.
    }
}

function createRuntimeLifecycle({
    config,
    logger,
    metrics,
    producerRedis,
    workerRedis,
    queues,
    queueEvents,
    worker,
    redisHealth,
    browserManager,
}) {
    const state = {
        started: false,
        paused: false,
        closing: false,
        closed: false,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
        backgroundHealthy: true,
    }
    let startPromise = null
    let pausePromise = null
    let workerPausePromise = null
    let transientBrowserPause = null
    let closePromise = null
    let latestBrowserReady = safeBoolean(() => browserManager.isReady())
    let browserTransitionGeneration = 0
    let workerRunStarted = false
    let nextWorkerRunId = 0
    let activeWorkerRunId = null
    let expectedWorkerRunStopId = null
    let removeBrowserReadyListener = null
    let removeBrowserRecycleListener = null
    let recycleRequestPromise = null
    let memoryRecyclePromise = null
    let requestedRecycleReason = null
    let signalShutdown
    const shutdown = new Promise(resolve => {
        signalShutdown = resolve
    })
    const logError = createSafeErrorLogger(logger, config)
    const runReadyFields = {
        queueEvents: 'queueEventsReady',
        worker: 'workerReady',
    }

    function attachErrorListener(component, emitter) {
        if (typeof emitter?.on !== 'function') return
        emitter.on('error', error => {
            if (component === 'producerRedis' || component === 'workerRedis') {
                try {
                    metrics?.redisConnectionError?.()
                } catch (_error) {
                    // Metrics cannot affect the component error handler.
                }
            }
            logError(component, error)
        })
    }

    if (typeof worker?.on === 'function') {
        worker.on('stalled', jobId => {
            try {
                metrics?.jobStalled?.({ mode: 'unknown', attempt: 'unknown' })
            } catch (_error) {
                // Metrics cannot affect BullMQ event delivery.
            }
            try {
                logger?.warn?.({
                    event: 'worker_job_stalled',
                    jobId,
                    outcome: 'failure',
                })
            } catch (_error) {
                // Logging cannot affect BullMQ event delivery.
            }
        })
        const recordJobSettled = () => {
            try {
                browserManager.recordJobSettled?.()
            } catch (_error) {
                // Recycle accounting cannot affect BullMQ event delivery.
            }
        }
        worker.on('completed', recordJobSettled)
        worker.on('failed', recordJobSettled)
    }

    for (const [component, emitter] of [
        ['producerRedis', producerRedis],
        ['workerRedis', workerRedis],
        ...Object.entries(queues).map(([group, queue]) => [`queue.${group}`, queue]),
        ...Object.entries(queueEvents).map(([group, events]) => [`queueEvents.${group}`, events]),
        ['worker', worker],
    ]) {
        attachErrorListener(component, emitter)
    }

    function markRunFailed(component, error) {
        state.backgroundHealthy = false
        state[runReadyFields[component]] = false
        logError(component, error)
    }

    function settleWorkerRun(runId) {
        if (activeWorkerRunId === runId) activeWorkerRunId = null
    }

    function observeRun(component, runPromise, workerRunId = null) {
        void Promise.resolve(runPromise).then(
            () => {
                if (component === 'worker') {
                    settleWorkerRun(workerRunId)
                    if (expectedWorkerRunStopId === workerRunId) {
                        expectedWorkerRunStopId = null
                        return
                    }
                }
                if (state.closing || state.closed) return
                markRunFailed(component, new Error(`${component} run loop stopped unexpectedly`))
            },
            error => {
                if (component === 'worker') {
                    settleWorkerRun(workerRunId)
                    if (expectedWorkerRunStopId === workerRunId) {
                        expectedWorkerRunStopId = null
                    }
                }
                markRunFailed(component, error)
            },
        )
    }

    function observeWorkerRun(runPromise) {
        nextWorkerRunId += 1
        activeWorkerRunId = nextWorkerRunId
        observeRun('worker', runPromise, activeWorkerRunId)
    }

    function startRun(component, runner) {
        let runPromise
        try {
            runPromise = runner.run()
        } catch (error) {
            runPromise = Promise.reject(error)
        }
        if (component === 'worker') {
            observeWorkerRun(runPromise)
        } else {
            observeRun(component, runPromise)
        }
    }

    function resumeWorkerAndObserveRun() {
        const originalRun = worker.run
        const ownRunDescriptor = Object.getOwnPropertyDescriptor(worker, 'run')
        let runStarted = false

        // BullMQ 5.79.3 synchronously calls this.run() from resume() and drops
        // the returned promise. Intercept only that call so its loop is observed.
        Object.defineProperty(worker, 'run', {
            configurable: true,
            enumerable: ownRunDescriptor?.enumerable ?? false,
            writable: true,
            value(...args) {
                const runPromise = Reflect.apply(originalRun, this, args)
                observeWorkerRun(runPromise)
                runStarted = true
                return runPromise
            },
        })

        try {
            worker.resume()
            return runStarted
        } finally {
            if (ownRunDescriptor === undefined) {
                delete worker.run
            } else {
                Object.defineProperty(worker, 'run', ownRunDescriptor)
            }
        }
    }

    function observeTransientBrowserPause(pauseState, pauseResult) {
        return Promise.resolve(pauseResult).then(
            () => true,
            error => {
                if (!pauseState.failed) {
                    pauseState.failed = true
                    state.backgroundHealthy = false
                    state.workerReady = false
                    logError('worker', error)
                }
                return false
            },
        )
    }

    function startTransientBrowserPause() {
        if (transientBrowserPause !== null) return transientBrowserPause.promise

        const pauseState = {
            failed: false,
            promise: null,
            workerRunId: workerRunStarted ? activeWorkerRunId : null,
        }
        transientBrowserPause = pauseState
        if (workerRunStarted) expectedWorkerRunStopId = pauseState.workerRunId

        let pauseResult
        try {
            pauseResult = worker.pause(false)
        } catch (error) {
            pauseResult = Promise.reject(error)
        }
        pauseState.promise = observeTransientBrowserPause(pauseState, pauseResult)
        return pauseState.promise
    }

    function canResumeBrowserPause(generation, pauseState) {
        return generation === browserTransitionGeneration
            && transientBrowserPause === pauseState
            && latestBrowserReady
            && safeBoolean(() => browserManager.isReady())
            && state.backgroundHealthy
            && !state.paused
            && !state.closing
            && !state.closed
            && workerRunStarted
    }

    function resumeAfterBrowserPause(generation) {
        const pauseState = transientBrowserPause
        if (pauseState === null || !workerRunStarted) return

        void pauseState.promise.then(succeeded => {
            if (!succeeded || !canResumeBrowserPause(generation, pauseState)) return

            let runStarted
            try {
                runStarted = resumeWorkerAndObserveRun()
            } catch (error) {
                state.backgroundHealthy = false
                state.workerReady = false
                logError('worker', error)
                return
            }

            const continuedPausedRun = !runStarted
                && pauseState.workerRunId !== null
                && activeWorkerRunId === pauseState.workerRunId
            if (continuedPausedRun
                && expectedWorkerRunStopId === pauseState.workerRunId) {
                expectedWorkerRunStopId = null
            }

            transientBrowserPause = null
            state.workerReady = runStarted || continuedPausedRun
        })
    }

    function handleBrowserReadyChange(ready) {
        latestBrowserReady = Boolean(ready)
        browserTransitionGeneration += 1
        const generation = browserTransitionGeneration

        if (!latestBrowserReady) {
            state.workerReady = false
            if (!state.paused && !state.closing && !state.closed) {
                startTransientBrowserPause()
            }
            return
        }

        resumeAfterBrowserPause(generation)
    }

    function invalidateBrowserReconnects() {
        browserTransitionGeneration += 1
        state.workerReady = false
    }

    function settleTransientBrowserPause() {
        return transientBrowserPause === null
            ? Promise.resolve()
            : transientBrowserPause.promise
    }

    function handleBrowserRecycleRequest(reason) {
        if (state.closing || state.closed) return

        if (reason === 'container_memory') {
            // Stop fetching first, then close the browser to free Firefox memory
            // even while active jobs are still running. Those jobs can retry.
            startTransientBrowserPause()
            requestedRecycleReason = null
            memoryRecyclePromise = Promise.resolve().then(() => {
                if (state.closing || state.closed) return
                return browserManager.recycle(reason)
            })
            void memoryRecyclePromise.catch(() => {})
        } else if (reason !== 'container_memory') {
            requestedRecycleReason = reason
        }
        if (recycleRequestPromise !== null) return

        recycleRequestPromise = (async () => {
            while (memoryRecyclePromise !== null || requestedRecycleReason !== null) {
                const nextReason = requestedRecycleReason
                requestedRecycleReason = null
                const pauseSucceeded = await startTransientBrowserPause()
                if (!pauseSucceeded || state.closing || state.closed) return
                const immediateRecycle = memoryRecyclePromise
                memoryRecyclePromise = null
                await (immediateRecycle || browserManager.recycle(nextReason))
            }
        })().catch(error => {
            logError('browserRecycle', error)
        }).finally(() => {
            recycleRequestPromise = null
            if (!state.closing && !state.closed && state.backgroundHealthy
                && (memoryRecyclePromise !== null || requestedRecycleReason !== null)) {
                handleBrowserRecycleRequest(requestedRecycleReason || 'container_memory')
            }
        })
    }

    removeBrowserReadyListener = browserManager.onReadyChange(handleBrowserReadyChange)
    if (typeof browserManager.onRecycleRequest === 'function') {
        removeBrowserRecycleListener = browserManager.onRecycleRequest(handleBrowserRecycleRequest)
    }

    function canContinueStart() {
        return !state.paused && !state.closing && !state.closed
    }

    async function runStartupStep(operation) {
        let operationPromise
        try {
            operationPromise = Promise.resolve(operation())
        } catch (error) {
            operationPromise = Promise.reject(error)
        }

        const outcome = operationPromise.then(
            value => ({ status: 'fulfilled', value }),
            error => ({ status: 'rejected', error }),
        )
        const winner = await Promise.race([
            outcome,
            shutdown.then(() => ({ status: 'shutdown' })),
        ])

        if (winner.status === 'rejected') throw winner.error
        return winner.status === 'shutdown'
    }

    function start() {
        if (startPromise !== null) return startPromise

        startPromise = (async () => {
            try {
                let browserStart
                try {
                    browserStart = browserManager.start()
                } catch (error) {
                    browserStart = Promise.reject(error)
                }
                Promise.resolve(browserStart).catch(error => {
                    if (!state.closing && !state.closed) logError('browser', error)
                })

                if (await runStartupStep(() => Promise.all(Object.values(queues).map(queue => queue.waitUntilReady()))) || !canContinueStart()) return
                state.queueReady = true

                if (await runStartupStep(() => redisHealth.start()) || !canContinueStart()) return
                if (!redisHealth.isConnected()) {
                    throw new Error('Redis is not connected')
                }

                for (const events of Object.values(queueEvents)) startRun('queueEvents', events)
                if (await runStartupStep(() => Promise.all(Object.values(queueEvents).map(events => events.waitUntilReady()))) || !canContinueStart()) return
                state.queueEventsReady = true

                workerRunStarted = true
                startRun('worker', worker)
                if (!latestBrowserReady) startTransientBrowserPause()
                if (transientBrowserPause !== null) {
                    transientBrowserPause.workerRunId = activeWorkerRunId
                    expectedWorkerRunStopId = transientBrowserPause.workerRunId
                    if (latestBrowserReady) {
                        resumeAfterBrowserPause(browserTransitionGeneration)
                    }
                }
                if (await runStartupStep(() => worker.waitUntilReady()) || !canContinueStart()) return
                state.workerReady = latestBrowserReady
                    && transientBrowserPause === null
                    && state.backgroundHealthy
                state.started = true
            } catch (error) {
                // A real startup failure is terminal. Cleanup remains best effort so
                // the initiating error stays observable even if a close step fails.
                await close().catch(() => {})
                throw error
            }
        })()

        return startPromise
    }

    function isReady() {
        return state.started
            && !state.paused
            && !state.closing
            && !state.closed
            && state.backgroundHealthy
            && state.queueReady
            && state.queueEventsReady
            && safeBoolean(() => redisHealth.isConnected())
    }

    function pauseWorker() {
        if (workerPausePromise !== null) return workerPausePromise

        state.workerReady = false
        workerPausePromise = Promise.resolve().then(() => worker.pause(true))
        return workerPausePromise
    }

    function pause() {
        state.paused = true
        invalidateBrowserReconnects()
        if (pausePromise !== null) return pausePromise

        pausePromise = settleTransientBrowserPause().then(() => pauseWorker())
        return pausePromise
    }

    function close() {
        if (closePromise !== null) return closePromise

        state.closing = true
        state.paused = true
        state.queueReady = false
        state.queueEventsReady = false
        invalidateBrowserReconnects()
        if (removeBrowserReadyListener !== null) {
            removeBrowserReadyListener()
            removeBrowserReadyListener = null
        }
        if (removeBrowserRecycleListener !== null) {
            removeBrowserRecycleListener()
            removeBrowserRecycleListener = null
        }
        signalShutdown()

        closePromise = (async () => {
            let firstError = null

            async function attempt(operation) {
                try {
                    await operation()
                } catch (error) {
                    if (firstError === null) firstError = error
                }
            }

            const cleanupSteps = [
                () => settleTransientBrowserPause(),
                () => pauseWorker(),
                () => worker.close(),
                () => browserManager.close(),
                ...Object.values(queueEvents).map(events => () => events.close()),
                ...Object.values(queues).map(queue => () => queue.close()),
                () => redisHealth.stop(),
                () => producerRedis.quit(),
                () => workerRedis.quit(),
            ]
            for (const cleanup of cleanupSteps) await attempt(cleanup)

            state.started = false
            state.closing = false
            state.closed = true

            if (firstError !== null) throw firstError
        })()

        return closePromise
    }

    function snapshot() {
        return {
            ready: isReady(),
            started: state.started,
            paused: state.paused,
            closing: state.closing,
            closed: state.closed,
            browserReady: safeBoolean(() => browserManager.isReady()),
            queueReady: state.queueReady,
            queueEventsReady: state.queueEventsReady,
            workerReady: state.workerReady,
            backgroundHealthy: state.backgroundHealthy,
            redis: safeRedisSnapshot(redisHealth),
        }
    }

    return {
        start,
        pause,
        close,
        isReady,
        snapshot,
    }
}

function createQueueRuntime({
    config,
    Redis = IORedis,
    Queue = BullQueue,
    QueueEvents = BullQueueEvents,
    Worker = BullWorker,
    connect = defaultConnect,
    launchOptions = buildBrowserLaunchOptions(),
    browserRetryDelayMs = DEFAULT_BROWSER_RETRY_DELAY_MS,
    endpoints = defaultEndpoints,
    logger = NOOP_LOGGER,
    metrics = NOOP_METRICS,
    onUnrecoverableRecycle = () => process.kill(process.pid, 'SIGTERM'),
    clock = { now: Date.now },
    cancelPollMs = DEFAULT_CANCEL_POLL_MS,
    createPayloadCodec: createPayloadCodecFactory = createPayloadCodec,
    createResultStore: createResultStoreFactory = createResultStore,
    createRedisHealth: createRedisHealthFactory = createRedisHealth,
    createBrowserManager: createBrowserManagerFactory = createBrowserManager,
    createJobExecutor: createJobExecutorFactory = createJobExecutor,
    createJobProcessor: createJobProcessorFactory = createJobProcessor,
    createJobProducer: createJobProducerFactory = createJobProducer,
    createFairWorker: createFairWorkerFactory = createFairWorker,
    createVmJobRunner: createVmJobRunnerFactory = createVmJobRunner,
} = {}) {
    const components = assembleRuntimeComponents({
        config,
        Redis,
        Queue,
        QueueEvents,
        Worker,
        connect,
        launchOptions,
        browserRetryDelayMs,
        endpoints,
        clock,
        cancelPollMs,
        logger,
        metrics,
        onUnrecoverableRecycle,
        factories: {
            createPayloadCodec: createPayloadCodecFactory,
            createResultStore: createResultStoreFactory,
            createRedisHealth: createRedisHealthFactory,
            createBrowserManager: createBrowserManagerFactory,
            createJobExecutor: createJobExecutorFactory,
            createJobProcessor: createJobProcessorFactory,
            createJobProducer: createJobProducerFactory,
            createFairWorker: createFairWorkerFactory,
            createVmJobRunner: createVmJobRunnerFactory,
        },
    })
    bindMetricsCollector({ metrics, clock, ...components })
    const lifecycle = createRuntimeLifecycle({ config, logger, metrics, ...components })

    return {
        producer: components.producer,
        ...lifecycle,
    }
}

module.exports = {
    createQueueRuntime,
}
