const http = require('node:http')

const { connectBrowser } = require('../src/module/browserConnection')
const getSource = require('../src/endpoints/getSource')
const { createBrowserManager } = require('../src/module/browserManager')
const { buildBrowserLaunchOptions } = require('../src/module/browserLaunchOptions')
const { createRequestMetrics } = require('../src/module/requestMetrics')

const PROFILES = new Set(['success', 'timeout', 'abort', 'mixed'])

function positiveInteger(value, name, fallback) {
    const selected = value === undefined ? fallback : Number(value)
    if (!Number.isSafeInteger(selected) || selected < 1) {
        throw new Error(`${name} must be a positive integer`)
    }
    return selected
}

function loadStressConfig(env = process.env) {
    const profile = env.STRESS_PROFILE || 'success'
    if (!PROFILES.has(profile)) throw new Error('STRESS_PROFILE is unsupported')

    return {
        profile,
        requests: positiveInteger(env.STRESS_REQUESTS, 'STRESS_REQUESTS', 1000),
        concurrency: positiveInteger(env.STRESS_CONCURRENCY, 'STRESS_CONCURRENCY', 1),
        successTimeoutMs: positiveInteger(
            env.STRESS_SUCCESS_TIMEOUT_MS,
            'STRESS_SUCCESS_TIMEOUT_MS',
            5000,
        ),
        timeoutRequestMs: positiveInteger(
            env.STRESS_TIMEOUT_REQUEST_MS,
            'STRESS_TIMEOUT_REQUEST_MS',
            1000,
        ),
        cleanupTimeoutMs: positiveInteger(
            env.STRESS_CLEANUP_TIMEOUT_MS,
            'STRESS_CLEANUP_TIMEOUT_MS',
            2000,
        ),
        abortDelayMs: positiveInteger(env.STRESS_ABORT_DELAY_MS, 'STRESS_ABORT_DELAY_MS', 10),
        slowDelayMs: positiveInteger(env.STRESS_SLOW_DELAY_MS, 'STRESS_SLOW_DELAY_MS', 3000),
        sampleEvery: positiveInteger(env.STRESS_SAMPLE_EVERY, 'STRESS_SAMPLE_EVERY', 250),
        recycleMaxJobs: positiveInteger(
            env.STRESS_RECYCLE_MAX_JOBS,
            'STRESS_RECYCLE_MAX_JOBS',
            10,
        ),
        recycleHeapUsedBytes: positiveInteger(
            env.STRESS_RECYCLE_HEAP_USED_BYTES,
            'STRESS_RECYCLE_HEAP_USED_BYTES',
            256 * 1024 * 1024,
        ),
        maxHeapGrowthBytes: positiveInteger(
            env.STRESS_MAX_HEAP_GROWTH_BYTES,
            'STRESS_MAX_HEAP_GROWTH_BYTES',
            96 * 1024 * 1024,
        ),
    }
}

function profileForRequest(profile, requestNumber) {
    if (profile !== 'mixed') return profile
    return ['success', 'timeout', 'abort'][(requestNumber - 1) % 3]
}

function startFixtureServer({ slowDelayMs }) {
    const server = http.createServer((request, response) => {
        if (request.url === '/ok') {
            response.writeHead(200, { 'content-type': 'text/html' })
            response.end('<!doctype html><title>memory-stress</title><p>ok</p>')
            return
        }
        if (request.url === '/slow') {
            const timer = setTimeout(() => {
                if (response.destroyed) return
                response.writeHead(200, { 'content-type': 'text/html' })
                response.end('<!doctype html><title>slow</title><p>slow</p>')
            }, slowDelayMs)
            response.on('close', () => clearTimeout(timer))
            return
        }
        response.writeHead(404)
        response.end()
    })

    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject)
            const address = server.address()
            resolve({
                origin: `http://127.0.0.1:${address.port}`,
                close: () => new Promise((resolveClose, rejectClose) => {
                    server.closeAllConnections?.()
                    server.close(error => error ? rejectClose(error) : resolveClose())
                }),
            })
        })
    })
}

function createRecycleGate(browserManager) {
    let active = 0
    let requestedReason = null
    let recyclePromise = null
    const waiters = new Set()

    function wake() {
        for (const resolve of [...waiters]) resolve()
        waiters.clear()
    }

    function maybeRecycle() {
        if (active !== 0 || requestedReason === null || recyclePromise !== null) return
        const reason = requestedReason
        requestedReason = null
        recyclePromise = browserManager.recycle(reason).finally(() => {
            recyclePromise = null
            wake()
            maybeRecycle()
        })
    }

    const removeListener = browserManager.onRecycleRequest(reason => {
        requestedReason ||= reason
        maybeRecycle()
    })

    async function acquire() {
        while (requestedReason !== null || recyclePromise !== null) {
            maybeRecycle()
            if (recyclePromise !== null) await recyclePromise
            else await new Promise(resolve => waiters.add(resolve))
        }
        active += 1
    }

    function release() {
        active -= 1
        browserManager.recordJobSettled()
        maybeRecycle()
        if (active === 0 && recyclePromise === null && requestedReason === null) wake()
    }

    async function settle() {
        while (active !== 0 || requestedReason !== null || recyclePromise !== null) {
            maybeRecycle()
            if (recyclePromise !== null) await recyclePromise
            else await new Promise(resolve => waiters.add(resolve))
        }
    }

    return { acquire, release, settle, close: removeListener }
}

async function captureSample(browserManager, completed) {
    global.gc?.()
    await new Promise(resolve => setImmediate(resolve))
    const memory = process.memoryUsage()
    return {
        completed,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        rssBytes: memory.rss,
        ...(await browserManager.snapshot()),
    }
}

async function runStress({
    config,
    connectBrowser: connectForStress = connectBrowser,
    launchOptions = buildBrowserLaunchOptions(),
    print = console.log,
    signal,
} = {}) {
    if (!config) throw new Error('stress config is required')
    const fixture = await startFixtureServer(config)
    const metrics = createRequestMetrics()
    const browserManager = createBrowserManager({
        connect: connectForStress,
        launchOptions,
        metrics,
        logger: { info() {}, error() {} },
        recycleMaxJobs: config.recycleMaxJobs,
        recycleHeapUsedBytes: config.recycleHeapUsedBytes,
    })
    const gate = createRecycleGate(browserManager)
    const counts = { success: 0, timeout: 0, abort: 0, unexpected: 0 }
    const unexpectedErrors = {}
    const samples = []
    let issued = 0
    let completed = 0

    async function execute(requestNumber) {
        const profile = profileForRequest(config.profile, requestNumber)
        const controller = new AbortController()
        const onStop = () => controller.abort()
        let abortTimer = null
        if (profile === 'abort') {
            abortTimer = setTimeout(() => controller.abort(), config.abortDelayMs)
        }
        signal?.addEventListener('abort', onStop, { once: true })
        if (signal?.aborted) onStop()

        await gate.acquire()
        try {
            const path = profile === 'success' ? '/ok' : '/slow'
            await getSource(
                { url: `${fixture.origin}${path}` },
                {
                    browser: browserManager.getBrowser(),
                    signal: controller.signal,
                    timeoutMs: profile === 'timeout'
                        ? config.timeoutRequestMs
                        : config.successTimeoutMs,
                    cleanupTimeoutMs: config.cleanupTimeoutMs,
                    metrics,
                    onOperationDetached: pendingOperation => {
                        browserManager.trackPendingOperation(pendingOperation)
                    },
                    onCleanupTimeout: (_resource, pendingOperation) => {
                        browserManager.requestRecycle('cleanup_timeout', pendingOperation)
                    },
                },
            )
            if (profile === 'success') counts.success += 1
            else counts.unexpected += 1
        } catch (error) {
            if (profile === 'timeout' && error?.code === 'BROWSER_TIMEOUT') counts.timeout += 1
            else if (profile === 'abort' && error?.code === 'REQUEST_ABORTED') counts.abort += 1
            else {
                counts.unexpected += 1
                const key = typeof error?.code === 'string'
                    ? error.code
                    : error instanceof Error ? error.name : 'unknown'
                unexpectedErrors[key] = (unexpectedErrors[key] || 0) + 1
            }
        } finally {
            if (abortTimer !== null) clearTimeout(abortTimer)
            signal?.removeEventListener('abort', onStop)
            gate.release()
        }
    }

    try {
        await browserManager.start()
        const baseline = await captureSample(browserManager, 0)
        samples.push(baseline)
        print(JSON.stringify({ event: 'stress_sample', ...baseline }))

        async function worker() {
            while (issued < config.requests && !signal?.aborted) {
                issued += 1
                const requestNumber = issued
                await execute(requestNumber)
                completed += 1
                if (completed % config.sampleEvery === 0) {
                    const sample = await captureSample(browserManager, completed)
                    samples.push(sample)
                    print(JSON.stringify({ event: 'stress_sample', ...sample }))
                }
            }
        }

        await Promise.all(Array.from({ length: config.concurrency }, () => worker()))
        await gate.settle()
        const final = await captureSample(browserManager, completed)
        samples.push(final)
        const heapGrowthBytes = final.heapUsedBytes - baseline.heapUsedBytes
        // Chromium can retain a small generation-local background target after
        // startup; per-request Page/context growth must still return exactly.
        const browserTargetTolerance = 2
        const resourcesReturnedToBaseline = final.browserContexts <= baseline.browserContexts
            && final.browserPages <= baseline.browserPages
            && final.browserTargets <= baseline.browserTargets + browserTargetTolerance
            && final.browserDisconnectListeners <= baseline.browserDisconnectListeners
            && final.browserPendingOperations === 0
        const passed = counts.unexpected === 0
            && completed === config.requests
            && heapGrowthBytes <= config.maxHeapGrowthBytes
            && resourcesReturnedToBaseline
        const summary = {
            event: 'stress_summary',
            passed,
            profile: config.profile,
            concurrency: config.concurrency,
            requests: config.requests,
            completed,
            counts,
            unexpectedErrors,
            heapGrowthBytes,
            browserTargetTolerance,
            resourcesReturnedToBaseline,
            baseline,
            final,
            sampleCount: samples.length,
        }
        print(JSON.stringify(summary))
        return summary
    } finally {
        gate.close()
        await browserManager.close().catch(() => {})
        await fixture.close().catch(() => {})
    }
}

async function main() {
    const controller = new AbortController()
    const stop = () => controller.abort()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
        const summary = await runStress({ config: loadStressConfig(), signal: controller.signal })
        process.exitCode = summary.passed ? 0 : 1
    } finally {
        process.removeListener('SIGINT', stop)
        process.removeListener('SIGTERM', stop)
    }
}

if (require.main === module) {
    void main().catch(error => {
        console.error(JSON.stringify({
            event: 'stress_failed',
            error: error instanceof Error ? error.message : 'unknown error',
        }))
        process.exitCode = 1
    })
}

module.exports = {
    createRecycleGate,
    loadStressConfig,
    profileForRequest,
    runStress,
    startFixtureServer,
}
