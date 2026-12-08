const { createRequestMetrics } = require('../src/module/requestMetrics')

test('exports token failure stages, measured phase durations and all observed 407s', async () => {
    const metrics = createRequestMetrics()
    metrics.observeTokenExecution({
        mode: 'turnstile-min', attempt: 2, stage: 'token_wait', errorCode: 'BROWSER_TIMEOUT',
        challengeScriptStatus: 200, challengeScriptResponses: 2, challengeScript407s: 1,
        navigationMs: 25, scriptLoadMs: 1000, tokenWaitMs: 59000,
        requestFailures: 3, clickDispatched: 7, turnstileErrors: 2, turnstileErrorCode: '300010',
    })
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_token_attempts_total{mode="turnstile-min",attempt="2",outcome="failure",stage="token_wait",script_status="2xx"} 1')
    expect(text).toContain('cf_clearance_scraper_token_stage_duration_seconds_sum{mode="turnstile-min",attempt="2",stage="token_wait",outcome="failure"} 59')
    expect(text).toContain('cf_clearance_scraper_token_stage_duration_seconds_sum{mode="turnstile-min",attempt="2",stage="navigation",outcome="failure"} 0.025')
    expect(text).toContain('cf_clearance_scraper_token_activity_total{mode="turnstile-min",event="script_responses"} 2')
    expect(text).toContain('cf_clearance_scraper_token_activity_total{mode="turnstile-min",event="script_407_responses"} 1')
    expect(text).toContain('cf_clearance_scraper_token_widget_error_attempts_total{mode="turnstile-min",code="300010"} 1')
})

test('bounds token labels and omits missing or invalid phase durations', async () => {
    const metrics = createRequestMetrics()
    metrics.observeTokenExecution({ mode: 'turnstile-min', stage: 'completed', attempt: 1,
        navigationMs: 0, scriptLoadMs: null, tokenWaitMs: NaN })
    metrics.observeTokenExecution({ mode: 'turnstile-max', attempt: 'secret-id', stage: 'secret-stage',
        challengeScriptStatus: 'password=secret', tokenWaitMs: -1,
        turnstileErrors: 1, turnstileErrorCode: 'secret-code' })
    metrics.observeTokenExecution({ mode: 'source', stage: 'completed' })
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_token_attempts_total{mode="turnstile-min",attempt="1",outcome="success",stage="completed",script_status="none"} 1')
    expect(text).toContain('cf_clearance_scraper_token_attempts_total{mode="turnstile-max",attempt="unknown",outcome="failure",stage="unknown",script_status="other"} 1')
    expect(text).toContain('cf_clearance_scraper_token_stage_duration_seconds_count{mode="turnstile-min",attempt="1",stage="navigation",outcome="success"} 1')
    expect(text).not.toMatch(/token_stage_duration_seconds_count\{[^\n]*stage="(?:script_load|token_wait)"/)
    expect(text).not.toMatch(/secret|password|token_attempts_total\{mode="source"/)
    expect(text).toContain('cf_clearance_scraper_token_widget_error_attempts_total{mode="turnstile-max",code="other"} 1')
})

test('does not count a returned token as success when endpoint cleanup fails', async () => {
    const metrics = createRequestMetrics()
    metrics.observeTokenExecution({ mode: 'turnstile-max', attempt: 1, stage: 'completed',
        errorCode: 'BROWSER_CONTEXT_CLEANUP_TIMEOUT' })
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_token_attempts_total{mode="turnstile-max",attempt="1",outcome="failure",stage="completed",script_status="none"} 1')
    expect(text).not.toContain('outcome="success"')
})

test('exposes retry decisions, original errors, remaining budget and whole-container memory', async () => {
    const metrics = createRequestMetrics()
    metrics.jobFailed({ mode: 'turnstile-min', attempt: 1, errorCode: 'BROWSER_TIMEOUT' })
    metrics.retryBudget({ mode: 'turnstile-min', stage: 'after_failure', decision: 'rejected' })
    metrics.observeRemainingBudget({ mode: 'turnstile-min', attempt: 1, remainingBudgetMs: 79000 })
    metrics.bindCollector(() => ({ containerMemoryUsedBytes: 1073741824, containerMemoryLimitBytes: 2147483648 }))
    metrics.jobFailed({ mode: 'private-host', attempt: 'secret-id', errorCode: 'https://user:password@proxy.test' })
    metrics.retryBudget({ mode: 'private-host', stage: 'secret', decision: 'secret' })
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_job_errors_total{mode="turnstile-min",attempt="1",error_code="BROWSER_TIMEOUT"} 1')
    expect(text).toContain('cf_clearance_scraper_retry_budget_decisions_total{mode="turnstile-min",stage="after_failure",decision="rejected"} 1')
    expect(text).toContain('cf_clearance_scraper_worker_remaining_budget_seconds_sum{mode="turnstile-min",attempt="1"} 79')
    expect(text).toContain('cf_clearance_scraper_container_memory_used_bytes 1073741824')
    expect(text).toContain('cf_clearance_scraper_container_memory_limit_bytes 2147483648')
    expect(text).not.toMatch(/secret|private-host|proxy.test|password/)
})

const REQUIRED_FAMILIES = [
    'cf_clearance_scraper_http_requests_in_flight',
    'cf_clearance_scraper_http_requests_total',
    'cf_clearance_scraper_worker_active_jobs',
    'cf_clearance_scraper_queue_waiting_jobs',
    'cf_clearance_scraper_queue_oldest_wait_seconds',
    'cf_clearance_scraper_jobs_completed_total',
    'cf_clearance_scraper_jobs_failed_total',
    'cf_clearance_scraper_jobs_stalled_total',
    'cf_clearance_scraper_queue_wait_seconds',
    'cf_clearance_scraper_job_execution_seconds',
    'cf_clearance_scraper_request_duration_seconds',
    'cf_clearance_scraper_browser_restarts_total',
    'cf_clearance_scraper_redis_connection_errors_total',
    'cf_clearance_scraper_result_bytes',
    'cf_clearance_scraper_process_resident_memory_bytes',
    'cf_clearance_scraper_nodejs_heap_size_used_bytes',
    'cf_clearance_scraper_nodejs_external_memory_bytes',
    'cf_clearance_scraper_browser_contexts',
    'cf_clearance_scraper_browser_pages',
    'cf_clearance_scraper_browser_targets',
    'cf_clearance_scraper_browser_disconnect_listeners',
    'cf_clearance_scraper_browser_generation',
    'cf_clearance_scraper_browser_jobs_since_restart',
    'cf_clearance_scraper_browser_recycle_in_progress',
    'cf_clearance_scraper_browser_pending_operations',
    'cf_clearance_scraper_browser_recycles_total',
    'cf_clearance_scraper_browser_pending_cleanups',
    'cf_clearance_scraper_browser_cleanup_total',
    'cf_clearance_scraper_browser_cleanup_duration_seconds',
]

test('renders every distributed queue metric family from an isolated Registry', async () => {
    const first = createRequestMetrics({ collectorTimeoutMs: 25 })
    const second = createRequestMetrics({ collectorTimeoutMs: 25 })

    first.bindCollector(async () => ({
        waitingJobs: 4,
        delayedJobs: 2,
        oldestWaitSeconds: 8.5,
        browserReady: true,
        browserContexts: 3,
        browserPages: 2,
        browserTargets: 5,
        browserDisconnectListeners: 2,
        browserGeneration: 4,
        browserJobsSinceRestart: 17,
        browserRecycleInProgress: true,
        browserPendingOperations: 2,
        redisMemoryRatio: 0.42,
    }))
    const finishHttp = first.startHttpRequest()
    const finishWorker = first.startWorkerJob()
    first.jobStarted({ mode: 'source', attempt: 1, queueWaitMs: 1250 })
    first.jobStalled({ mode: 'source', attempt: 1 })
    first.browserRestarted()
    first.browserRecycle({ reason: 'heap_limit', outcome: 'started' })
    const finishCleanup = first.startBrowserCleanup('context')
    finishCleanup({ outcome: 'success', durationMs: 25 })
    first.redisConnectionError()
    first.observeResultBytes(1234)
    finishWorker({ mode: 'source', attempt: 1, outcome: 'success', executionMs: 2500 })
    finishHttp({ mode: 'source', statusCode: 200, outcome: 'success', durationMs: 3000 })

    const [firstText, secondText] = await Promise.all([first.render(), second.render()])

    expect(first.contentType).toBe('text/plain; version=0.0.4; charset=utf-8')
    for (const family of REQUIRED_FAMILIES) {
        expect(firstText).toContain(`# TYPE ${family} `)
    }
    expect(firstText).toContain('cf_clearance_scraper_queue_waiting_jobs 4')
    expect(firstText).toContain('cf_clearance_scraper_queue_delayed_jobs 2')
    expect(firstText).toContain('cf_clearance_scraper_queue_oldest_wait_seconds 8.5')
    expect(firstText).toContain('cf_clearance_scraper_browser_ready 1')
    expect(firstText).toContain('cf_clearance_scraper_browser_contexts 3')
    expect(firstText).toContain('cf_clearance_scraper_browser_pages 2')
    expect(firstText).toContain('cf_clearance_scraper_browser_targets 5')
    expect(firstText).toContain('cf_clearance_scraper_browser_disconnect_listeners 2')
    expect(firstText).toContain('cf_clearance_scraper_browser_generation 4')
    expect(firstText).toContain('cf_clearance_scraper_browser_jobs_since_restart 17')
    expect(firstText).toContain('cf_clearance_scraper_browser_recycle_in_progress 1')
    expect(firstText).toContain('cf_clearance_scraper_browser_pending_operations 2')
    expect(firstText).toContain(
        'cf_clearance_scraper_browser_recycles_total{reason="heap_limit",outcome="started"} 1',
    )
    expect(firstText).toContain(
        'cf_clearance_scraper_browser_cleanup_total{resource="context",outcome="success"} 1',
    )
    expect(firstText).toContain('cf_clearance_scraper_browser_pending_cleanups{resource="context"} 0')
    expect(firstText).toContain('cf_clearance_scraper_redis_memory_ratio 0.42')
    expect(firstText).toContain('cf_clearance_scraper_jobs_completed_total{mode="source",attempt="1"} 1')
    expect(firstText).toContain('cf_clearance_scraper_result_bytes_sum 1234')
    expect(secondText).toContain(
        'cf_clearance_scraper_jobs_completed_total{mode="unknown",attempt="unknown"} 0',
    )
    expect(secondText).not.toContain('cf_clearance_scraper_queue_waiting_jobs 4')
})

test('keeps timed-out cleanup visible as pending until the underlying work settles', async () => {
    const metrics = createRequestMetrics()
    const finish = metrics.startBrowserCleanup('operation')

    finish({ outcome: 'timeout', durationMs: 50, settled: false })
    let text = await metrics.render()
    expect(text).toContain(
        'cf_clearance_scraper_browser_cleanup_total{resource="operation",outcome="timeout"} 1',
    )
    expect(text).toContain(
        'cf_clearance_scraper_browser_pending_cleanups{resource="operation"} 1',
    )

    finish({ settled: true })
    text = await metrics.render()
    expect(text).toContain(
        'cf_clearance_scraper_browser_cleanup_total{resource="operation",outcome="timeout"} 1',
    )
    expect(text).toContain(
        'cf_clearance_scraper_browser_pending_cleanups{resource="operation"} 0',
    )
})

test.each([
    [200, undefined, 'success'],
    [399, undefined, 'success'],
    [400, undefined, 'bad_request'],
    [401, undefined, 'unauthorized'],
    [403, undefined, 'failure'],
    [404, undefined, 'not_found'],
    [410, undefined, 'not_found'],
    [429, undefined, 'rejected'],
    [503, undefined, 'unavailable'],
    [504, undefined, 'timeout'],
    [500, undefined, 'failure'],
    [200, 'aborted', 'aborted'],
    [404, 'aborted', 'aborted'],
])('maps HTTP status %i and override %p to bounded outcome %s exactly once', async (
    statusCode,
    outcome,
    expectedOutcome,
) => {
    const metrics = createRequestMetrics({ clock: { now: () => 1000 } })
    const finish = metrics.startHttpRequest()

    finish({ mode: 'source', statusCode, outcome, durationMs: 25 })
    finish({
        mode: 'https://example.test/private',
        statusCode: 599,
        outcome: 'customer-controlled',
        durationMs: 999,
    })

    const text = await metrics.render()
    expect(text).toContain(
        `cf_clearance_scraper_http_requests_total{mode="source",outcome="${expectedOutcome}"} 1`,
    )
    expect(text).toContain(
        `cf_clearance_scraper_request_duration_seconds_count{mode="source",outcome="${expectedOutcome}"} 1`,
    )
    expect(text).not.toContain('statusCode=')
    expect(text).not.toContain('customer-controlled')
    expect(text).not.toContain('example.test')
})

test('uses only bounded low-cardinality labels and normalizes untrusted values', async () => {
    const metrics = createRequestMetrics()
    metrics.observeTokenExecution({ mode: 'turnstile-min', attempt: 1, stage: 'completed' })
    const finishWorker = metrics.startWorkerJob()
    metrics.jobStarted({
        mode: 'https://example.test/private?token=secret',
        attempt: 'request-id-123',
        queueWaitMs: 1,
    })
    finishWorker({
        mode: 'https://example.test/private?token=secret',
        attempt: 'request-id-123',
        outcome: 'arbitrary-customer-value',
        executionMs: 2,
    })

    const text = await metrics.render()
    const labels = [...text.matchAll(/\{([^}]*)\}/gu)]
        .flatMap(match => [...match[1].matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)=/gu)])
        .map(match => match[1])

    // `le` is Prometheus' required histogram bucket boundary, not an
    // application-controlled cardinality label.
    expect(new Set(labels)).toEqual(new Set([
        'mode', 'attempt', 'outcome', 'reason', 'resource', 'le',
        'stage', 'script_status', 'event', 'code',
        'major', 'minor', 'patch', 'space', 'type', 'version',
    ]))
    expect(text).toContain('mode="unknown"')
    expect(text).toContain('attempt="unknown"')
    expect(text).not.toContain('example.test')
    expect(text).not.toContain('request-id-123')
    expect(text).not.toContain('arbitrary-customer-value')
})

test('keeps finish hooks idempotent and observability failures fail-safe', async () => {
    const metrics = createRequestMetrics({ collectorTimeoutMs: 5 })
    metrics.bindCollector(() => new Promise(() => {}))
    const finishHttp = metrics.startHttpRequest()
    const finishWorker = metrics.startWorkerJob()

    expect(() => {
        metrics.jobStarted(null)
        metrics.jobStalled({ mode: Symbol('unsafe'), attempt: -10 })
        metrics.observeResultBytes(Number.NaN)
        metrics.browserRecycle({ reason: 'secret-value', outcome: 'secret-value' })
        const finishCleanup = metrics.startBrowserCleanup('secret-value')
        finishCleanup({ outcome: 'secret-value' })
        finishCleanup({ outcome: 'success' })
        finishWorker({ outcome: 'failure' })
        finishWorker({ outcome: 'success' })
        finishHttp({ statusCode: 500, outcome: 'failure' })
        finishHttp({ statusCode: 200, outcome: 'success' })
    }).not.toThrow()

    await expect(metrics.render()).resolves.toContain(
        'cf_clearance_scraper_http_requests_in_flight 0',
    )
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_worker_active_jobs 0')
    expect(text).toContain(
        'cf_clearance_scraper_http_requests_total{mode="unknown",outcome="failure"} 1',
    )
    expect(text).toContain('cf_clearance_scraper_jobs_failed_total{mode="unknown",attempt="unknown"} 1')
    expect(text).not.toContain('secret-value')
})


test('exposes bounded class queue and local slot gauges alongside aggregate gauges', async () => {
    const metrics = createRequestMetrics()
    metrics.bindCollector(async () => ({ waitingJobs: 9, delayedJobs: 2, oldestWaitSeconds: 8,
        queueClasses: { token: { waitingJobs: 7, delayedJobs: 2, oldestWaitSeconds: 8 },
            source: { waitingJobs: 2, delayedJobs: 0, oldestWaitSeconds: 3 } },
        activeClasses: { token: 5, source: 1, arbitrary: 999 },
    }))
    const text = await metrics.render()
    expect(text).toContain('cf_clearance_scraper_queue_waiting_jobs 9')
    expect(text).toContain('cf_clearance_scraper_queue_class_waiting_jobs{queue_class="token"} 7')
    expect(text).toContain('cf_clearance_scraper_queue_class_delayed_jobs{queue_class="source"} 0')
    expect(text).toContain('cf_clearance_scraper_queue_class_oldest_wait_seconds{queue_class="source"} 3')
    expect(text).toContain('cf_clearance_scraper_worker_class_active_jobs{queue_class="token"} 5')
    expect(text).toContain('cf_clearance_scraper_worker_class_active_jobs{queue_class="source"} 1')
    expect(text).not.toContain('arbitrary')
})
