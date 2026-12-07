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

function createMetrics() {
    const totals = new Map()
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
            return `${lines.join('\n')}\n`
        },
    })
}

module.exports = { createMetrics }
