const IORedis = require('ioredis')
const {
    Queue: BullQueue,
    QueueEvents: BullQueueEvents,
    Worker: BullWorker,
} = require('bullmq')
const { connect: defaultConnect } = require('../module/connectBrowser')

const getSource = require('../endpoints/getSource')
const awsWafVmSession = require('../endpoints/awsWafVmSession')
const cfsolveSource = require('../endpoints/cfsolveSource')
const solveTurnstileMin = require('../endpoints/solveTurnstile.min')
const solveTurnstileMax = require('../endpoints/solveTurnstile.max')
const wafSession = require('../endpoints/wafSession')
const { buildBrowserLaunchOptions } = require('../module/browserLaunchOptions')
const { createBrowserManager } = require('../module/browserManager')
const { createBoundedJobRunner } = require('../module/boundedJobRunner')
const { createFairWorker } = require('./fairWorker')
const { createCfsolveProducer } = require('../module/cfsolveProducer')
const { createJobExecutor } = require('../module/jobExecutor')
const { createJobProducer } = require('./jobProducer')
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
    awsWafVmSession,
    cfsolveSource,
    solveTurnstileMin,
    solveTurnstileMax,
    wafSession,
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
        logger,
        metrics,
    })
    const executor = factories.createJobExecutor({
        browserManager,
        browserTimeoutMs: config.timeouts.browserMs,
        endpoints,
        metrics,
    })
    const processor = factories.createJobProcessor({
        codec,
        executor,
        resultStore,
        redis: workerRedis,
        prefix: config.queue.prefix,
        clock,
        cancelPollMs,
        logger,
        metrics,
    })

    // Two queues with one fair dispatcher: source (job-board) work keeps
    // reserved slots so a token backlog cannot starve it. The unsuffixed name
    // stays the token queue so in-flight jobs from older pods still drain.
    const names = { token: config.queue.name, source: `${config.queue.name}-source` }
    const groups = Object.keys(names)
    const queues = {}
    const queueEvents = {}
    for (const group of groups) {
        queues[group] = new Queue(names[group], {
            connection: producerRedis,
            prefix: config.queue.prefix,
        })
        configureProducerQueueMaxListeners(queues[group], config.queue.maxWaiting)
        queueEvents[group] = new QueueEvents(names[group], {
            connection: workerRedis,
            prefix: config.queue.prefix,
            autorun: false,
            blockingTimeout: 1000,
        })
    }
    const worker = factories.createFairWorker({
        Worker,
        names,
        connection: workerRedis,
        prefix: config.queue.prefix,
        processor,
        queueEvents,
        concurrency: config.queue.workerConcurrency,
        sourceReservedSlots: config.queue.sourceReservedSlots,
    })
    // Admission is shared across both queues, so waiting counts are summed.
    const getWaitingCount = async () => {
        const counts = await Promise.all(groups.map(group => queues[group].getWaitingCount()))
        return counts.reduce((total, count) => total + count, 0)
    }
    const queueProducers = Object.fromEntries(groups.map(group => [group, factories.createJobProducer({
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
        sourceRequestDeadlineMs: config.timeouts.sourceRequestMs,
        sourceQueueWaitTimeoutMs: config.timeouts.sourceQueueWaitMs,
        requestDeadlineMs: config.timeouts.requestMs,
        attempts: config.queue.attempts,
        backoffMs: config.queue.backoffMs,
        clock,
        logger,
    })]))
    const browserProducer = {
        submit(data, options) {
            const group = data?.mode === 'source' ? 'source' : 'token'
            return queueProducers[group].submit(data, options)
        },
    }
    // Lifecycle and metrics expect single components; aggregate the two queues.
    const queueFacade = {
        waitUntilReady: () => Promise.all(groups.map(group => queues[group].waitUntilReady())),
        getWaitingCount,
        getDelayedCount: () => Promise.all(groups.map(group => queues[group].getDelayedCount()))
            .then(counts => counts.reduce((total, count) => total + count, 0)),
        getWaiting: async (start = 0, end = 0) => {
            const lists = await Promise.all(groups.map(group => queues[group].getWaiting(0, 0)))
            const oldest = lists.filter(list => list.length > 0)
                .map(list => list[0])
                .sort((left, right) => Number(left.timestamp) - Number(right.timestamp))
            return oldest.slice(start, end < 0 ? undefined : end + 1)
        },
        on: (...args) => groups.forEach(group => queues[group].on(...args)),
        close: () => Promise.all(groups.map(group => queues[group].close())),
    }
    const queueEventsFacade = {
        on: (...args) => groups.forEach(group => queueEvents[group].on(...args)),
        run: () => Promise.all(groups.map(group => queueEvents[group].run())),
        waitUntilReady: () => Promise.all(groups.map(group => queueEvents[group].waitUntilReady())),
        close: () => Promise.all(groups.map(group => queueEvents[group].close())),
    }

    // The native cfsolve engine runs in this process, outside BullMQ, and keeps
    // its own bounded slots. It only owns the source deadline; the browser
    // producer above owns browser capacity.
    const sourceDeadlineMs = Math.min(
        config.timeouts.requestMs,
        config.timeouts.sourceRequestMs || config.timeouts.requestMs,
    )
    const cfsolveRunner = factories.createBoundedJobRunner({
        execute: (data, { signal, requestId, timeoutMs }) => executor.execute(data, {
            signal,
            requestId,
            requestTimeoutMs: timeoutMs,
        }),
        concurrency: config.queue?.cfsolveWorkerConcurrency ?? 1,
        maxWaiting: config.queue?.maxWaiting,
        requestTimeoutMs: sourceDeadlineMs,
    })
    // AWS WAF VM jobs are short-lived child processes: bounded like cfsolve but
    // with their own slots, so a busy token queue cannot starve them.
    const vmRunner = factories.createBoundedJobRunner({
        execute: (data, { signal, requestId, timeoutMs }) => executor.execute(data, {
            signal,
            requestId,
            requestTimeoutMs: timeoutMs,
        }),
        concurrency: config.queue.vmWorkerConcurrency ?? 2,
        maxWaiting: config.queue.maxWaiting,
        requestTimeoutMs: config.timeouts.browserMs,
    })
    const cfsolveProducer = factories.createCfsolveProducer({
        nativeProducer: cfsolveRunner,
        browserProducer,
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
            return browserProducer.submit(data, options)
        },
    }

    return {
        producerRedis,
        workerRedis,
        queue: queueFacade,
        queueEvents: queueEventsFacade,
        queues,
        worker,
        producer,
        redisHealth,
        browserManager,
    }
}

function bindMetricsCollector({ metrics, queue, redisHealth, browserManager, clock }) {
    if (typeof metrics?.bindCollector !== 'function') return

    try {
        metrics.bindCollector(async () => {
            const [waitingJobs, delayedJobs, oldestJobs] = await Promise.all([
                queue.getWaitingCount(),
                queue.getDelayedCount(),
                queue.getWaiting(0, 0),
            ])
            const oldestTimestamp = Number(oldestJobs?.[0]?.timestamp)
            const oldestWaitSeconds = Number.isFinite(oldestTimestamp)
                ? Math.max(0, clock.now() - oldestTimestamp) / 1000
                : 0
            const redis = safeRedisSnapshot(redisHealth)

            return {
                waitingJobs,
                delayedJobs,
                oldestWaitSeconds,
                browserReady: safeBoolean(() => browserManager.isReady()),
                redisMemoryRatio: Number.isFinite(redis.utilizationPercent)
                    ? redis.utilizationPercent / 100
                    : 0,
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
    queue,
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
    let closePromise = null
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
    }

    for (const [component, emitter] of [
        ['producerRedis', producerRedis],
        ['workerRedis', workerRedis],
        ['queue', queue],
        ['queueEvents', queueEvents],
        ['worker', worker],
    ]) {
        attachErrorListener(component, emitter)
    }

    function markRunFailed(component, error) {
        state.backgroundHealthy = false
        state[runReadyFields[component]] = false
        logError(component, error)
    }

    function observeRun(component, runPromise) {
        void Promise.resolve(runPromise).then(
            () => {
                if (state.closing || state.closed) return
                markRunFailed(component, new Error(`${component} run loop stopped unexpectedly`))
            },
            error => markRunFailed(component, error),
        )
    }

    function startRun(component, runner) {
        let runPromise
        try {
            runPromise = runner.run()
        } catch (error) {
            runPromise = Promise.reject(error)
        }
        observeRun(component, runPromise)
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
                if (await runStartupStep(() => browserManager.start()) || !canContinueStart()) return
                if (!browserManager.isReady()) {
                    throw new Error('Browser is not ready')
                }

                if (await runStartupStep(() => queue.waitUntilReady()) || !canContinueStart()) return
                state.queueReady = true

                if (await runStartupStep(() => redisHealth.start()) || !canContinueStart()) return
                if (!redisHealth.isConnected()) {
                    throw new Error('Redis is not connected')
                }

                startRun('queueEvents', queueEvents)
                if (await runStartupStep(() => queueEvents.waitUntilReady()) || !canContinueStart()) return
                state.queueEventsReady = true

                startRun('worker', worker)
                if (await runStartupStep(() => worker.waitUntilReady()) || !canContinueStart()) return
                state.workerReady = true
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
            && state.workerReady
            && safeBoolean(() => browserManager.isReady())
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
        if (pausePromise !== null) return pausePromise

        pausePromise = pauseWorker()
        return pausePromise
    }

    function close() {
        if (closePromise !== null) return closePromise

        state.closing = true
        state.paused = true
        state.queueReady = false
        state.queueEventsReady = false
        state.workerReady = false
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
                () => pauseWorker(),
                () => worker.close(),
                () => browserManager.close(),
                () => queueEvents.close(),
                () => queue.close(),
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
    launchOptions = buildBrowserLaunchOptions(process.env),
    browserRetryDelayMs = DEFAULT_BROWSER_RETRY_DELAY_MS,
    endpoints = defaultEndpoints,
    logger = NOOP_LOGGER,
    metrics = NOOP_METRICS,
    clock = { now: Date.now },
    cancelPollMs = DEFAULT_CANCEL_POLL_MS,
    createPayloadCodec: createPayloadCodecFactory = createPayloadCodec,
    createResultStore: createResultStoreFactory = createResultStore,
    createRedisHealth: createRedisHealthFactory = createRedisHealth,
    createBrowserManager: createBrowserManagerFactory = createBrowserManager,
    createJobExecutor: createJobExecutorFactory = createJobExecutor,
    createJobProcessor: createJobProcessorFactory = createJobProcessor,
    createJobProducer: createJobProducerFactory = createJobProducer,
    createBoundedJobRunner: createBoundedJobRunnerFactory = createBoundedJobRunner,
    createCfsolveProducer: createCfsolveProducerFactory = createCfsolveProducer,
    createFairWorker: createFairWorkerFactory = createFairWorker,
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
        factories: {
            createPayloadCodec: createPayloadCodecFactory,
            createResultStore: createResultStoreFactory,
            createRedisHealth: createRedisHealthFactory,
            createBrowserManager: createBrowserManagerFactory,
            createJobExecutor: createJobExecutorFactory,
            createJobProcessor: createJobProcessorFactory,
            createJobProducer: createJobProducerFactory,
            createBoundedJobRunner: createBoundedJobRunnerFactory,
            createCfsolveProducer: createCfsolveProducerFactory,
            createFairWorker: createFairWorkerFactory,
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
