const MODES = Object.freeze(['source', 'turnstile-min', 'turnstile-max', 'waf-session', 'unknown'])
const OUTCOMES = Object.freeze([
    'success',
    'bad_request',
    'unauthorized',
    'not_found',
    'rejected',
    'timeout',
    'aborted',
    'unavailable',
    'failure',
])
const CFSOLVE_OUTCOMES = Object.freeze(['success', 'failure', 'timeout', 'aborted'])
const CFSOLVE_SESSION_EVENTS = Object.freeze(['hit', 'miss', 'wait', 'store', 'refresh', 'evict'])
const CFSOLVE_DURATION_BUCKETS = Object.freeze([0.1, 0.5, 1, 5, 10, 20, 30, 60, 150])

function cfsolveStatusClass(status) {
    return Number.isInteger(status) && status >= 200 && status <= 599
        ? `${Math.floor(status / 100)}xx`
        : 'none'
}

function finiteNonNegative(value) {
    return Number.isFinite(value) && value >= 0 ? value : 0
}

function createMetrics() {
    const totals = new Map()
    const cfsolveRequests = new Map()
    const cfsolveSessionEvents = new Map()
    const cfsolveDurations = new Map()
    let activeRequests = 0
    let browserReady = false
    let browserLaunchAttempts = 0
    let browserLaunchFailures = 0

    function key(mode, outcome) {
        return `${MODES.includes(mode) ? mode : 'unknown'}\0${OUTCOMES.includes(outcome) ? outcome : 'failure'}`
    }

    function record(mode, outcome) {
        const metricKey = key(mode, outcome)
        totals.set(metricKey, (totals.get(metricKey) || 0) + 1)
    }

    return Object.freeze({
        contentType: 'text/plain; version=0.0.4; charset=utf-8',
        requestStarted() {
            activeRequests += 1
        },
        requestFinished(mode, outcome) {
            activeRequests = Math.max(0, activeRequests - 1)
            record(mode, outcome)
        },
        // Facade used by the HTTP layer: returns a completion callback so a
        // request is counted exactly once, whether it finished or was aborted.
        startHttpRequest({ method, route } = {}) {
            activeRequests += 1
            let finished = false
            return function finish({ statusCode, mode, outcome } = {}) {
                if (finished) return
                finished = true
                activeRequests = Math.max(0, activeRequests - 1)
                record(mode, outcome || (statusCode >= 200 && statusCode < 400 ? 'success' : 'failure'))
            }
        },
        setBrowserReady(value) {
            browserReady = value === true
        },
        browserLaunchStarted() {
            browserLaunchAttempts += 1
        },
        browserLaunchFailed() {
            browserLaunchFailures += 1
        },
        // Native cfsolve engine: outcomes are closed enums and status classes,
        // never targets, headers or credentials.
        observeCfsolveExecution({ outcome, status, durationMs } = {}) {
            const safeOutcome = CFSOLVE_OUTCOMES.includes(outcome) ? outcome : 'failure'
            const requestKey = `${safeOutcome}\0${cfsolveStatusClass(status)}`
            cfsolveRequests.set(requestKey, (cfsolveRequests.get(requestKey) || 0) + 1)

            let histogram = cfsolveDurations.get(safeOutcome)
            if (!histogram) {
                histogram = {
                    counts: new Array(CFSOLVE_DURATION_BUCKETS.length).fill(0),
                    count: 0,
                    sum: 0,
                }
                cfsolveDurations.set(safeOutcome, histogram)
            }
            const seconds = finiteNonNegative(durationMs) / 1000
            histogram.count += 1
            histogram.sum += seconds
            for (let index = 0; index < CFSOLVE_DURATION_BUCKETS.length; index += 1) {
                if (seconds <= CFSOLVE_DURATION_BUCKETS[index]) histogram.counts[index] += 1
            }
        },
        observeCfsolveSessionCache(event) {
            if (!CFSOLVE_SESSION_EVENTS.includes(event)) return
            cfsolveSessionEvents.set(event, (cfsolveSessionEvents.get(event) || 0) + 1)
        },
        snapshot() {
            return {
                activeRequests,
                browserReady,
                browserLaunchAttempts,
                browserLaunchFailures,
            }
        },
        render() {
            const lines = [
                '# HELP cfcs_active_requests In-flight scraper requests.',
                '# TYPE cfcs_active_requests gauge',
                `cfcs_active_requests ${activeRequests}`,
                '# HELP cfcs_browser_ready Whether the browser is ready.',
                '# TYPE cfcs_browser_ready gauge',
                `cfcs_browser_ready ${browserReady ? 1 : 0}`,
                '# HELP cfcs_browser_launch_attempts_total Browser launch attempts.',
                '# TYPE cfcs_browser_launch_attempts_total counter',
                `cfcs_browser_launch_attempts_total ${browserLaunchAttempts}`,
                '# HELP cfcs_browser_launch_failures_total Browser launch failures.',
                '# TYPE cfcs_browser_launch_failures_total counter',
                `cfcs_browser_launch_failures_total ${browserLaunchFailures}`,
                '# HELP cfcs_requests_total Scraper requests by mode and outcome.',
                '# TYPE cfcs_requests_total counter',
            ]
            for (const [metricKey, value] of [...totals.entries()].sort()) {
                const [mode, outcome] = metricKey.split('\0')
                lines.push(`cfcs_requests_total{mode="${mode}",outcome="${outcome}"} ${value}`)
            }
            if (cfsolveRequests.size > 0) {
                lines.push(
                    '# HELP cfcs_cfsolve_requests_total Native cfsolve executions by outcome and target HTTP status class.',
                    '# TYPE cfcs_cfsolve_requests_total counter',
                )
                for (const [metricKey, value] of [...cfsolveRequests.entries()].sort()) {
                    const [outcome, statusClass] = metricKey.split('\0')
                    lines.push(`cfcs_cfsolve_requests_total{outcome="${outcome}",status_class="${statusClass}"} ${value}`)
                }
            }
            if (cfsolveSessionEvents.size > 0) {
                lines.push(
                    '# HELP cfcs_cfsolve_session_cache_total Worker-local CF clearance cache events.',
                    '# TYPE cfcs_cfsolve_session_cache_total counter',
                )
                for (const [event, value] of [...cfsolveSessionEvents.entries()].sort()) {
                    lines.push(`cfcs_cfsolve_session_cache_total{event="${event}"} ${value}`)
                }
            }
            if (cfsolveDurations.size > 0) {
                lines.push(
                    '# HELP cfcs_cfsolve_execution_seconds Native cfsolve execution time, excluding admission wait.',
                    '# TYPE cfcs_cfsolve_execution_seconds histogram',
                )
                for (const [outcome, histogram] of [...cfsolveDurations.entries()].sort()) {
                    for (let index = 0; index < CFSOLVE_DURATION_BUCKETS.length; index += 1) {
                        lines.push(`cfcs_cfsolve_execution_seconds_bucket{outcome="${outcome}",le="${CFSOLVE_DURATION_BUCKETS[index]}"} ${histogram.counts[index]}`)
                    }
                    lines.push(`cfcs_cfsolve_execution_seconds_bucket{outcome="${outcome}",le="+Inf"} ${histogram.count}`)
                    lines.push(`cfcs_cfsolve_execution_seconds_sum{outcome="${outcome}"} ${histogram.sum}`)
                    lines.push(`cfcs_cfsolve_execution_seconds_count{outcome="${outcome}"} ${histogram.count}`)
                }
            }
            return `${lines.join('\n')}\n`
        },
    })
}

module.exports = { createMetrics }
