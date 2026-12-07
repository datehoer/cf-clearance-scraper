const { performance } = require('node:perf_hooks')

const ALLOWED_MODES = new Set([
    'source',
    'turnstile-min',
    'turnstile-max',
    'waf-session',
])
const DEFAULT_REQUEST_TIMEOUT_MS = 200000

function positiveInteger(value, name) {
    if (!Number.isInteger(value) || value < 1) {
        throw new TypeError(`${name} must be a positive integer`)
    }
    return value
}

function optionalRequestLimit(value) {
    if (value === undefined) return null
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('totalRequests must be a non-negative safe integer')
    }
    return value
}

function optionalDuration(value) {
    if (value === undefined) return null
    if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError('durationSeconds must be greater than zero')
    }
    return value
}

function percentile(sorted, percentileValue) {
    if (sorted.length === 0) return null
    const index = Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1)
    return sorted[index]
}

function rounded(value) {
    return Math.round(value * 1000) / 1000
}

function latencySummary(values) {
    if (values.length === 0) {
        return {
            count: 0,
            min: null,
            max: null,
            mean: null,
            p50: null,
            p95: null,
            p99: null,
        }
    }

    const sorted = [...values].sort((left, right) => left - right)
    const total = sorted.reduce((sum, value) => sum + value, 0)
    return {
        count: sorted.length,
        min: rounded(sorted[0]),
        max: rounded(sorted[sorted.length - 1]),
        mean: rounded(total / sorted.length),
        p50: rounded(percentile(sorted, 50)),
        p95: rounded(percentile(sorted, 95)),
        p99: rounded(percentile(sorted, 99)),
    }
}

async function runLoad({
    concurrency,
    totalRequests,
    durationSeconds,
    request,
} = {}) {
    const workerCount = positiveInteger(concurrency, 'concurrency')
    const requestLimit = optionalRequestLimit(totalRequests)
    const durationLimit = optionalDuration(durationSeconds)
    if (requestLimit === null && durationLimit === null) {
        throw new TypeError('totalRequests or durationSeconds is required')
    }
    if (typeof request !== 'function') {
        throw new TypeError('request must be a function')
    }

    const startedAt = performance.now()
    const deadlineAt = durationLimit === null
        ? Number.POSITIVE_INFINITY
        : startedAt + (durationLimit * 1000)
    const statuses = {}
    const latencies = []
    let issued = 0
    let completed = 0
    let succeeded = 0
    let unexpected = 0
    let errors = 0

    function reserveRequest() {
        if (requestLimit !== null && issued >= requestLimit) return null
        if (performance.now() >= deadlineAt) return null
        issued += 1
        return issued
    }

    function recordStatus(status) {
        statuses[status] = (statuses[status] || 0) + 1
    }

    async function workerLoop(workerId) {
        while (true) {
            const requestNumber = reserveRequest()
            if (requestNumber === null) return

            const requestStartedAt = performance.now()
            try {
                const response = await request({ requestNumber, workerId })
                const measuredMs = performance.now() - requestStartedAt
                const responseDuration = Number(response?.durationMs)
                const durationMs = Number.isFinite(responseDuration) && responseDuration >= 0
                    ? responseDuration
                    : measuredMs
                latencies.push(durationMs)

                const status = Number(response?.status)
                if (Number.isInteger(status) && status >= 100 && status <= 599) {
                    recordStatus(String(status))
                    if (status >= 200 && status < 300) succeeded += 1
                    else unexpected += 1
                } else {
                    recordStatus('invalid')
                    unexpected += 1
                }
            } catch (_error) {
                latencies.push(performance.now() - requestStartedAt)
                recordStatus('error')
                errors += 1
                unexpected += 1
            }
            completed += 1

            // A synchronous request implementation must not monopolize the event loop
            // during a duration-bounded run.
            await new Promise(resolve => setImmediate(resolve))
        }
    }

    await Promise.all(Array.from(
        { length: workerCount },
        (_value, workerId) => workerLoop(workerId + 1),
    ))

    return {
        concurrency: workerCount,
        totalRequests: requestLimit,
        durationSeconds: durationLimit,
        elapsedMs: rounded(performance.now() - startedAt),
        started: issued,
        completed,
        succeeded,
        unexpected,
        errors,
        statuses,
        latencyMs: latencySummary(latencies),
    }
}

function requiredUrl(value, name) {
    if (!value) throw new Error(`${name} is required`)
    let parsed
    try {
        parsed = new URL(value)
    } catch (_error) {
        throw new Error(`${name} must be an HTTP(S) URL`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${name} must be an HTTP(S) URL`)
    }
    return parsed.toString()
}

function integerEnvironmentValue(value, name, fallback) {
    const selected = value === undefined ? fallback : Number(value)
    return positiveInteger(selected, name)
}

function durationEnvironmentValue(value, fallback) {
    const selected = value === undefined ? fallback : Number(value)
    if (!Number.isFinite(selected) || selected <= 0) {
        throw new Error('LOAD_DURATION_SECONDS must be greater than zero')
    }
    return selected
}

function requiredEnvironmentText(value, name, mode) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(name + ' is required when LOAD_MODE=' + mode)
    }
    return value
}

function loadCliConfig(env) {
    const mode = env.LOAD_MODE || 'source'
    if (!ALLOWED_MODES.has(mode)) throw new Error('LOAD_MODE is unsupported')
    const siteKey = mode === 'turnstile-min'
        ? requiredEnvironmentText(env.LOAD_SITE_KEY, 'LOAD_SITE_KEY', mode)
        : null

    return {
        endpoint: requiredUrl(env.LOAD_ENDPOINT, 'LOAD_ENDPOINT'),
        targetUrl: requiredUrl(env.LOAD_TARGET_URL, 'LOAD_TARGET_URL'),
        mode,
        concurrency: integerEnvironmentValue(env.LOAD_CONCURRENCY, 'LOAD_CONCURRENCY', 18),
        durationSeconds: durationEnvironmentValue(env.LOAD_DURATION_SECONDS, 60),
        requestTimeoutMs: integerEnvironmentValue(
            env.LOAD_REQUEST_TIMEOUT_MS,
            'LOAD_REQUEST_TIMEOUT_MS',
            DEFAULT_REQUEST_TIMEOUT_MS,
        ),
        clientKey: env.CLIENT_KEY || null,
        siteKey,
    }
}

function createHttpRequest({
    endpoint,
    targetUrl,
    mode,
    siteKey,
    clientKey,
    requestTimeoutMs,
    fetchImpl,
    timeoutSignal = AbortSignal.timeout,
}) {
    if (typeof fetchImpl !== 'function') throw new Error('Global fetch is unavailable')

    return async function request() {
        const startedAt = performance.now()
        const headers = { 'content-type': 'application/json' }
        if (clientKey) headers['x-client-key'] = clientKey
        const body = { url: targetUrl, mode }
        if (mode === 'turnstile-min') body.siteKey = siteKey
        const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: timeoutSignal(requestTimeoutMs),
        })
        await response.arrayBuffer()
        return {
            status: response.status,
            durationMs: performance.now() - startedAt,
        }
    }
}

async function main({ env = process.env, fetchImpl = global.fetch, print = console.log } = {}) {
    const config = loadCliConfig(env)
    const summary = await runLoad({
        concurrency: config.concurrency,
        durationSeconds: config.durationSeconds,
        request: createHttpRequest({ ...config, fetchImpl }),
    })
    print(JSON.stringify(summary))
    return summary.unexpected === 0 ? 0 : 1
}

if (require.main === module) {
    void main().then(
        exitCode => {
            process.exitCode = exitCode
        },
        () => {
            console.error(JSON.stringify({ error: 'load_test_failed' }))
            process.exitCode = 1
        },
    )
}

module.exports = {
    createHttpRequest,
    loadCliConfig,
    main,
    runLoad,
}
