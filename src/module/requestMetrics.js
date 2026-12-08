const {
    collectDefaultMetrics,
    Counter,
    Gauge,
    Histogram,
    Registry,
} = require('prom-client')

const PREFIX = 'cf_clearance_scraper_'
const DEFAULT_COLLECTOR_TIMEOUT_MS = 1000
const MODES = new Set(['source', 'turnstile-min', 'turnstile-max', 'waf-session'])
const CLEANUP_RESOURCES = new Set(['page', 'context', 'navigation', 'response', 'operation'])
const CLEANUP_OUTCOMES = new Set(['success', 'timeout', 'failure'])
const RECYCLE_REASONS = new Set([
    'cleanup_timeout',
    'heap_limit',
    'container_memory',
    'max_jobs',
    'manual',
    'browser_disconnect',
])
const RECYCLE_OUTCOMES = new Set(['started', 'success', 'failure', 'skipped'])
const JOB_ERROR_CODES = new Set([
    'BROWSER_NOT_READY', 'BROWSER_TIMEOUT', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED',
    'RETRY_BUDGET_EXHAUSTED', 'SOURCE_CHALLENGE_TIMEOUT', 'SOURCE_NAVIGATION_FAILED',
    'INVALID_JOB_PAYLOAD', 'JOB_EXECUTION_FAILED', 'UNSUPPORTED_JOB_MODE',
    'REDIS_UNAVAILABLE',
])
const RETRY_STAGES = new Set(['after_failure', 'before_execution'])
const RETRY_DECISIONS = new Set(['allowed', 'rejected'])
const TOKEN_STAGES = new Set(['context', 'navigation', 'script_load', 'token_wait', 'token_read', 'completed'])
const WIDGET_CODES = new Set(['300010', '300030', '600010'])
const TOKEN_PHASES = { navigation: 'navigationMs', script_load: 'scriptLoadMs', token_wait: 'tokenWaitMs' }
const TOKEN_ACTIVITY = {
    script_responses: 'challengeScriptResponses', script_407_responses: 'challengeScript407s',
    request_failures: 'requestFailures', clicks: 'clickDispatched', click_errors: 'clickErrors',
    solver_errors: 'solverErrors', page_script_errors: 'pageScriptErrors',
    widget_errors: 'turnstileErrors', widget_timeouts: 'turnstileTimeouts',
}

function scriptStatusLabel(value) {
    if (value === undefined || value === null) return 'none'
    if (!Number.isInteger(value) || value < 100 || value > 599) return 'other'
    if ([401, 403, 407, 429].includes(value)) return String(value)
    return `${Math.floor(value / 100)}xx`
}

function finiteNonNegative(value, fallback = 0) {
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 ? number : fallback
}

function modeLabel(value) {
    return typeof value === 'string' && MODES.has(value) ? value : 'unknown'
}

function attemptLabel(value) {
    const attempt = Number(value)
    return Number.isInteger(attempt) && attempt >= 1 && attempt <= 10
        ? String(attempt)
        : 'unknown'
}

function boundedLabel(value, allowed) {
    return typeof value === 'string' && allowed.has(value) ? value : 'unknown'
}

function httpOutcomeLabel(statusCode, override) {
    if (override === 'aborted') return 'aborted'

    const status = Number(statusCode)
    if (!Number.isInteger(status)) return 'failure'
    if (status >= 200 && status < 400) return 'success'
    if (status === 400) return 'bad_request'
    if (status === 401) return 'unauthorized'
    if (status === 404 || status === 410) return 'not_found'
    if (status === 429) return 'rejected'
    if (status === 503) return 'unavailable'
    if (status === 504) return 'timeout'
    return 'failure'
}

function createRequestMetrics({
    collectorTimeoutMs = DEFAULT_COLLECTOR_TIMEOUT_MS,
    clock = { now: Date.now },
} = {}) {
    const registry = new Registry()
    let collector = null

    collectDefaultMetrics({
        register: registry,
        prefix: PREFIX,
    })

    const httpInFlight = new Gauge({
        name: `${PREFIX}http_requests_in_flight`,
        help: 'Current HTTP requests being served by this Pod.',
        registers: [registry],
    })
    const httpRequests = new Counter({
        name: `${PREFIX}http_requests_total`,
        help: 'Completed scraper HTTP requests by bounded final outcome.',
        labelNames: ['mode', 'outcome'],
        registers: [registry],
    })
    const workerActive = new Gauge({
        name: `${PREFIX}worker_active_jobs`,
        help: 'Current BullMQ jobs executing in this Pod.',
        registers: [registry],
    })
    const queueWaiting = new Gauge({
        name: `${PREFIX}queue_waiting_jobs`,
        help: 'Current globally waiting BullMQ jobs; use max across Pods.',
        registers: [registry],
    })
    const queueDelayed = new Gauge({
        name: `${PREFIX}queue_delayed_jobs`,
        help: 'Current globally delayed BullMQ jobs; use max across Pods.',
        registers: [registry],
    })
    const queueOldestWait = new Gauge({
        name: `${PREFIX}queue_oldest_wait_seconds`,
        help: 'Age of the oldest globally waiting BullMQ job; use max across Pods.',
        registers: [registry],
    })
    const queueClassWaiting = new Gauge({
        name: `${PREFIX}queue_class_waiting_jobs`, help: 'Globally waiting jobs per queue class; use max across Pods.',
        labelNames: ['queue_class'], registers: [registry],
    })
    const queueClassDelayed = new Gauge({
        name: `${PREFIX}queue_class_delayed_jobs`, help: 'Globally delayed jobs per queue class; use max across Pods.',
        labelNames: ['queue_class'], registers: [registry],
    })
    const queueClassOldestWait = new Gauge({
        name: `${PREFIX}queue_class_oldest_wait_seconds`, help: 'Oldest waiting age per queue class; use max across Pods.',
        labelNames: ['queue_class'], registers: [registry],
    })
    const workerClassActive = new Gauge({
        name: `${PREFIX}worker_class_active_jobs`, help: 'Jobs holding a browser slot in this Pod per queue class.',
        labelNames: ['queue_class'], registers: [registry],
    })
    const browserReady = new Gauge({
        name: `${PREFIX}browser_ready`,
        help: 'Whether Chromium is ready in this Pod.',
        registers: [registry],
    })
    const redisMemoryRatio = new Gauge({
        name: `${PREFIX}redis_memory_ratio`,
        help: 'Redis used memory divided by configured maxmemory; use max across Pods.',
        registers: [registry],
    })
    const jobsCompleted = new Counter({
        name: `${PREFIX}jobs_completed_total`,
        help: 'BullMQ jobs completed by this Pod.',
        labelNames: ['mode', 'attempt'],
        registers: [registry],
    })
    const jobsFailed = new Counter({
        name: `${PREFIX}jobs_failed_total`,
        help: 'BullMQ jobs failed by this Pod.',
        labelNames: ['mode', 'attempt'],
        registers: [registry],
    })
    const jobsStalled = new Counter({
        name: `${PREFIX}jobs_stalled_total`,
        help: 'BullMQ stalled events observed by this Pod.',
        labelNames: ['mode', 'attempt'],
        registers: [registry],
    })
    const jobErrors = new Counter({
        name: `${PREFIX}job_errors_total`,
        help: 'Failed worker attempts by bounded error code; retry budget rejection is counted separately.',
        labelNames: ['mode', 'attempt', 'error_code'], registers: [registry],
    })
    const retryBudgets = new Counter({
        name: `${PREFIX}retry_budget_decisions_total`,
        help: 'Retry budget admission checks after failure and before execution; stages are separate checks.',
        labelNames: ['mode', 'stage', 'decision'], registers: [registry],
    })
    const tokenAttempts = new Counter({
        name: `${PREFIX}token_attempts_total`,
        help: 'Token endpoint attempts reporting diagnostics, by final phase and last observed SDK status; not final HTTP requests.',
        labelNames: ['mode', 'attempt', 'outcome', 'stage', 'script_status'], registers: [registry],
    })
    const tokenPhaseDuration = new Histogram({
        name: `${PREFIX}token_stage_duration_seconds`,
        help: 'Measured token phase duration, labelled by overall endpoint attempt outcome; unreached or unmeasured phases are omitted.',
        labelNames: ['mode', 'attempt', 'stage', 'outcome'],
        buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 45, 60, 90],
        registers: [registry],
    })
    const tokenActivity = new Counter({
        name: `${PREFIX}token_activity_total`,
        help: 'Observed SDK responses, solver activity and page events, including events during cleanup; counts events, not requests.',
        labelNames: ['mode', 'event'], registers: [registry],
    })
    const tokenWidgetErrors = new Counter({
        name: `${PREFIX}token_widget_error_attempts_total`,
        help: 'Token attempts with a widget error, by last observed allowlisted code; other exact codes remain in logs.',
        labelNames: ['mode', 'code'], registers: [registry],
    })
    const remainingBudget = new Histogram({
        name: `${PREFIX}worker_remaining_budget_seconds`,
        help: 'Remaining absolute request budget when a worker claims an attempt.',
        labelNames: ['mode', 'attempt'], buckets: [0, 1, 5, 10, 20, 30, 60, 70, 90, 110, 150, 175, 250],
        registers: [registry],
    })
    const cfsolveRequests = new Counter({
        name: `${PREFIX}cfsolve_requests_total`,
        help: 'Native cfsolve executions by outcome and target HTTP status class.',
        labelNames: ['outcome', 'status_class'], registers: [registry],
    })
    const cfsolveSessionCache = new Counter({
        name: `${PREFIX}cfsolve_session_cache_total`,
        help: 'Worker-local native CF clearance cache events; no target or credential labels.',
        labelNames: ['event'], registers: [registry],
    })
    const cfsolveDuration = new Histogram({
        name: `${PREFIX}cfsolve_execution_seconds`,
        help: 'Native cfsolve execution time, excluding admission wait.',
        labelNames: ['outcome'], buckets: [0.1, 0.5, 1, 5, 10, 20, 30, 60, 150],
        registers: [registry],
    })
    const containerMemoryUsed = new Gauge({
        name: `${PREFIX}container_memory_used_bytes`,
        help: 'Cgroup v2 memory.current for the whole container, including Firefox and Xvfb.',
        registers: [registry],
    })
    const containerMemoryLimit = new Gauge({
        name: `${PREFIX}container_memory_limit_bytes`,
        help: 'Finite cgroup v2 memory.max for this container.',
        registers: [registry],
    })
    const queueWait = new Histogram({
        name: `${PREFIX}queue_wait_seconds`,
        help: 'Time from original enqueue until this attempt starts; attempts after the first include prior execution and backoff.',
        labelNames: ['mode', 'attempt'],
        buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 110, 175],
        registers: [registry],
    })
    const jobExecution = new Histogram({
        name: `${PREFIX}job_execution_seconds`,
        help: 'Time spent executing a distributed browser job.',
        labelNames: ['mode', 'attempt'],
        buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 45, 60, 90, 175],
        registers: [registry],
    })
    const requestDuration = new Histogram({
        name: `${PREFIX}request_duration_seconds`,
        help: 'End-to-end HTTP request duration.',
        labelNames: ['mode', 'outcome'],
        buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 110, 150, 175, 185],
        registers: [registry],
    })
    const browserRestarts = new Counter({
        name: `${PREFIX}browser_restarts_total`,
        help: 'Chromium reconnect attempts after a disconnect.',
        registers: [registry],
    })
    const redisErrors = new Counter({
        name: `${PREFIX}redis_connection_errors_total`,
        help: 'Redis connection and health-check errors observed by this Pod.',
        registers: [registry],
    })
    const resultBytes = new Histogram({
        name: `${PREFIX}result_bytes`,
        help: 'Uncompressed result size in bytes.',
        buckets: [256, 1024, 4096, 16384, 65536, 262144, 1048576, 5242880, 10485760],
        registers: [registry],
    })
    const browserContexts = new Gauge({
        name: `${PREFIX}browser_contexts`,
        help: 'Current Chromium browser contexts in this Pod.',
        registers: [registry],
    })
    const browserPages = new Gauge({
        name: `${PREFIX}browser_pages`,
        help: 'Current Chromium pages in this Pod.',
        registers: [registry],
    })
    const browserTargets = new Gauge({
        name: `${PREFIX}browser_targets`,
        help: 'Current Chromium targets in this Pod.',
        registers: [registry],
    })
    const browserDisconnectListeners = new Gauge({
        name: `${PREFIX}browser_disconnect_listeners`,
        help: 'Current JavaScript disconnected listeners attached to the Chromium handle.',
        registers: [registry],
    })
    const browserGeneration = new Gauge({
        name: `${PREFIX}browser_generation`,
        help: 'Monotonic browser generation number in this Pod.',
        registers: [registry],
    })
    const browserJobsSinceRestart = new Gauge({
        name: `${PREFIX}browser_jobs_since_restart`,
        help: 'Jobs settled using the current browser generation.',
        registers: [registry],
    })
    const browserRecycleInProgress = new Gauge({
        name: `${PREFIX}browser_recycle_in_progress`,
        help: 'Whether a browser recycle is currently in progress in this Pod.',
        registers: [registry],
    })
    const browserPendingOperations = new Gauge({
        name: `${PREFIX}browser_pending_operations`,
        help: 'Browser endpoint operations which outlived their request deadline.',
        registers: [registry],
    })
    const browserRecycles = new Counter({
        name: `${PREFIX}browser_recycles_total`,
        help: 'Browser recycle lifecycle events by bounded reason and outcome.',
        labelNames: ['reason', 'outcome'],
        registers: [registry],
    })
    const browserPendingCleanups = new Gauge({
        name: `${PREFIX}browser_pending_cleanups`,
        help: 'Browser resource cleanups which have started but not settled.',
        labelNames: ['resource'],
        registers: [registry],
    })
    const browserCleanup = new Counter({
        name: `${PREFIX}browser_cleanup_total`,
        help: 'Browser resource cleanup attempts by bounded resource and outcome.',
        labelNames: ['resource', 'outcome'],
        registers: [registry],
    })
    const browserCleanupDuration = new Histogram({
        name: `${PREFIX}browser_cleanup_duration_seconds`,
        help: 'Browser resource cleanup duration by bounded resource and outcome.',
        labelNames: ['resource', 'outcome'],
        buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
        registers: [registry],
    })

    // Make zero-value labelled counters visible before the first job.
    for (const counter of [jobsCompleted, jobsFailed, jobsStalled]) {
        counter.inc({ mode: 'unknown', attempt: 'unknown' }, 0)
    }
    httpRequests.inc({ mode: 'unknown', outcome: 'failure' }, 0)
    browserRecycles.inc({ reason: 'unknown', outcome: 'skipped' }, 0)
    browserPendingCleanups.set({ resource: 'unknown' }, 0)
    browserCleanup.inc({ resource: 'unknown', outcome: 'failure' }, 0)
    for (const mode of ['turnstile-min', 'turnstile-max']) {
        for (const event of Object.keys(TOKEN_ACTIVITY)) tokenActivity.inc({ mode, event }, 0)
        for (const code of [...WIDGET_CODES, 'other']) tokenWidgetErrors.inc({ mode, code }, 0)
    }

    function safely(operation) {
        try {
            return operation()
        } catch (_error) {
            return undefined
        }
    }

    function bindCollector(nextCollector) {
        collector = typeof nextCollector === 'function' ? nextCollector : null
    }

    function applyCollection(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return
        if (Object.hasOwn(snapshot, 'waitingJobs')) {
            queueWaiting.set(finiteNonNegative(snapshot.waitingJobs))
        }
        if (Object.hasOwn(snapshot, 'delayedJobs')) {
            queueDelayed.set(finiteNonNegative(snapshot.delayedJobs))
        }
        if (Object.hasOwn(snapshot, 'oldestWaitSeconds')) {
            queueOldestWait.set(finiteNonNegative(snapshot.oldestWaitSeconds))
        }
        for (const group of ['token', 'source']) {
            const labels = { queue_class: group }
            const queued = snapshot.queueClasses?.[group]
            if (queued) {
                queueClassWaiting.set(labels, finiteNonNegative(queued.waitingJobs))
                queueClassDelayed.set(labels, finiteNonNegative(queued.delayedJobs))
                queueClassOldestWait.set(labels, finiteNonNegative(queued.oldestWaitSeconds))
            }
            if (snapshot.activeClasses) workerClassActive.set(labels, finiteNonNegative(snapshot.activeClasses[group]))
        }
        if (Object.hasOwn(snapshot, 'browserReady')) {
            browserReady.set(snapshot.browserReady === true ? 1 : 0)
        }
        if (Number.isFinite(snapshot.containerMemoryUsedBytes)) {
            containerMemoryUsed.set(finiteNonNegative(snapshot.containerMemoryUsedBytes))
        }
        if (Number.isFinite(snapshot.containerMemoryLimitBytes)) {
            containerMemoryLimit.set(finiteNonNegative(snapshot.containerMemoryLimitBytes))
        }
        if (Object.hasOwn(snapshot, 'browserContexts')) {
            browserContexts.set(finiteNonNegative(snapshot.browserContexts))
        }
        if (Object.hasOwn(snapshot, 'browserPages')) {
            browserPages.set(finiteNonNegative(snapshot.browserPages))
        }
        if (Object.hasOwn(snapshot, 'browserTargets')) {
            browserTargets.set(finiteNonNegative(snapshot.browserTargets))
        }
        if (Object.hasOwn(snapshot, 'browserDisconnectListeners')) {
            browserDisconnectListeners.set(finiteNonNegative(snapshot.browserDisconnectListeners))
        }
        if (Object.hasOwn(snapshot, 'browserGeneration')) {
            browserGeneration.set(finiteNonNegative(snapshot.browserGeneration))
        }
        if (Object.hasOwn(snapshot, 'browserJobsSinceRestart')) {
            browserJobsSinceRestart.set(finiteNonNegative(snapshot.browserJobsSinceRestart))
        }
        if (Object.hasOwn(snapshot, 'browserRecycleInProgress')) {
            browserRecycleInProgress.set(snapshot.browserRecycleInProgress === true ? 1 : 0)
        }
        if (Object.hasOwn(snapshot, 'browserPendingOperations')) {
            browserPendingOperations.set(finiteNonNegative(snapshot.browserPendingOperations))
        }
        if (Object.hasOwn(snapshot, 'redisMemoryRatio')) {
            redisMemoryRatio.set(Math.min(1, finiteNonNegative(snapshot.redisMemoryRatio)))
        }
    }

    async function collectBounded() {
        if (collector === null) return
        let timer = null
        let operation
        try {
            operation = Promise.resolve().then(() => collector())
        } catch (_error) {
            return
        }
        // Always observe a collector which outlives the scrape timeout.
        void operation.catch(() => {})
        const timeoutMs = Number.isFinite(collectorTimeoutMs) && collectorTimeoutMs >= 0
            ? collectorTimeoutMs
            : DEFAULT_COLLECTOR_TIMEOUT_MS
        const timeout = new Promise(resolve => {
            timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
        })
        try {
            const result = await Promise.race([
                operation.then(value => ({ value }), () => ({ failed: true })),
                timeout,
            ])
            if (result && Object.hasOwn(result, 'value')) safely(() => applyCollection(result.value))
        } finally {
            if (timer !== null) clearTimeout(timer)
        }
    }

    function startHttpRequest() {
        safely(() => httpInFlight.inc())
        const startedAt = safely(() => clock.now())
        let finished = false
        return function finish({ mode, statusCode, outcome, durationMs } = {}) {
            if (finished) return
            finished = true
            safely(() => httpInFlight.dec())
            safely(() => {
                const labels = {
                    mode: modeLabel(mode),
                    outcome: httpOutcomeLabel(statusCode, outcome),
                }
                const measuredMs = Number.isFinite(Number(durationMs))
                    ? finiteNonNegative(durationMs)
                    : finiteNonNegative(clock.now() - startedAt)
                httpRequests.inc(labels)
                requestDuration.observe(labels, measuredMs / 1000)
            })
        }
    }

    function startWorkerJob() {
        safely(() => workerActive.inc())
        let finished = false
        return function finish({ mode, attempt, outcome, executionMs } = {}) {
            if (finished) return
            finished = true
            safely(() => workerActive.dec())
            const labels = { mode: modeLabel(mode), attempt: attemptLabel(attempt) }
            safely(() => {
                if (outcome === 'success') jobsCompleted.inc(labels)
                else jobsFailed.inc(labels)
            })
            if (Number.isFinite(Number(executionMs))) {
                safely(() => jobExecution.observe(labels, finiteNonNegative(executionMs) / 1000))
            }
        }
    }

    const facade = {
        contentType: registry.contentType,
        bindCollector: nextCollector => safely(() => bindCollector(nextCollector)),
        startHttpRequest: () => safely(() => startHttpRequest()) || (() => {}),
        startWorkerJob: () => safely(() => startWorkerJob()) || (() => {}),
        jobStarted(details = {}) {
            safely(() => queueWait.observe({
                mode: modeLabel(details?.mode),
                attempt: attemptLabel(details?.attempt),
            }, finiteNonNegative(details?.queueWaitMs) / 1000))
        },
        jobStalled(details = {}) {
            safely(() => jobsStalled.inc({
                mode: modeLabel(details?.mode),
                attempt: attemptLabel(details?.attempt),
            }))
        },
        jobFailed(details = {}) {
            safely(() => jobErrors.inc({ mode: modeLabel(details?.mode),
                attempt: attemptLabel(details?.attempt),
                error_code: boundedLabel(details?.errorCode, JOB_ERROR_CODES) }))
        },
        retryBudget(details = {}) {
            safely(() => retryBudgets.inc({ mode: modeLabel(details?.mode),
                stage: boundedLabel(details?.stage, RETRY_STAGES),
                decision: boundedLabel(details?.decision, RETRY_DECISIONS) }))
        },
        observeTokenExecution(details = {}) {
            safely(() => {
                if (!['turnstile-min', 'turnstile-max'].includes(details.mode)) return
                const mode = details.mode
                const attempt = attemptLabel(details.attempt)
                const outcome = !details.errorCode && details.stage === 'completed' ? 'success' : 'failure'
                tokenAttempts.inc({ mode, attempt, outcome,
                    stage: boundedLabel(details.stage, TOKEN_STAGES),
                    script_status: scriptStatusLabel(details.challengeScriptStatus) })
                for (const [stage, field] of Object.entries(TOKEN_PHASES)) {
                    const value = details[field]
                    if (Number.isFinite(value) && value >= 0) tokenPhaseDuration.observe({ mode, attempt, stage, outcome }, value / 1000)
                }
                for (const [event, field] of Object.entries(TOKEN_ACTIVITY)) {
                    const value = details[field]
                    if (Number.isInteger(value) && value > 0) tokenActivity.inc({ mode, event }, value)
                }
                if (details.turnstileErrors > 0) tokenWidgetErrors.inc({ mode,
                    code: WIDGET_CODES.has(details.turnstileErrorCode) ? details.turnstileErrorCode : 'other' })
            })
        },
        observeCfsolveExecution(details = {}) {
            safely(() => {
                const outcome = ['success', 'failure', 'timeout', 'aborted'].includes(details.outcome)
                    ? details.outcome : 'failure'
                const status = details.status
                const statusClass = Number.isInteger(status) && status >= 200 && status <= 599
                    ? `${Math.floor(status / 100)}xx` : 'none'
                cfsolveRequests.inc({ outcome, status_class: statusClass })
                cfsolveDuration.observe({ outcome }, finiteNonNegative(details.durationMs) / 1000)
            })
        },
        observeCfsolveSessionCache(event) {
            if (['hit', 'miss', 'wait', 'store', 'refresh', 'evict'].includes(event)) {
                safely(() => cfsolveSessionCache.inc({ event }))
            }
        },
        observeRemainingBudget(details = {}) {
            safely(() => remainingBudget.observe({ mode: modeLabel(details?.mode),
                attempt: attemptLabel(details?.attempt) }, finiteNonNegative(details?.remainingBudgetMs) / 1000))
        },
        browserRestarted() {
            safely(() => browserRestarts.inc())
        },
        browserRecycle(details = {}) {
            safely(() => browserRecycles.inc({
                reason: boundedLabel(details?.reason, RECYCLE_REASONS),
                outcome: boundedLabel(details?.outcome, RECYCLE_OUTCOMES),
            }))
        },
        startBrowserCleanup(resourceValue) {
            const resource = boundedLabel(resourceValue, CLEANUP_RESOURCES)
            const startedAt = safely(() => clock.now())
            let recorded = false
            let settled = false
            safely(() => browserPendingCleanups.inc({ resource }))
            return ({ outcome = 'failure', durationMs, settled: didSettle = true } = {}) => {
                if (!recorded) {
                    recorded = true
                    const normalizedOutcome = boundedLabel(outcome, CLEANUP_OUTCOMES)
                    safely(() => browserCleanup.inc({ resource, outcome: normalizedOutcome }))
                    safely(() => {
                        const measuredMs = Number.isFinite(Number(durationMs))
                            ? finiteNonNegative(durationMs)
                            : finiteNonNegative(clock.now() - startedAt)
                        browserCleanupDuration.observe(
                            { resource, outcome: normalizedOutcome },
                            measuredMs / 1000,
                        )
                    })
                }
                if (didSettle && !settled) {
                    settled = true
                    safely(() => browserPendingCleanups.dec({ resource }))
                }
            }
        },
        redisConnectionError() {
            safely(() => redisErrors.inc())
        },
        observeResultBytes(value) {
            safely(() => resultBytes.observe(finiteNonNegative(value)))
        },
        setBrowserReady(value) {
            safely(() => browserReady.set(value === true ? 1 : 0))
        },
        setRedisMemoryRatio(value) {
            safely(() => redisMemoryRatio.set(Math.min(1, finiteNonNegative(value))))
        },
        async render() {
            await collectBounded()
            return registry.metrics()
        },
    }

    return facade
}

module.exports = {
    createRequestMetrics,
}
