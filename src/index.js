const dotenv = require('dotenv')

const { createApp } = require('./app')
const { loadConfig } = require('./config')
const { createHealthState } = require('./module/healthState')
const { createLogger } = require('./module/logger')
const {
    createRequestTracker,
    installLifecycle,
} = require('./module/lifecycle')
const { createRequestMetrics } = require('./module/requestMetrics')
const { createLocalRuntime } = require('./queue/localRuntime')
const { createQueueRuntime } = require('./queue/runtime')

const REQUEST_TIMEOUT_MS = 185000
const SHUTDOWN_GRACE_MS = 270000

function listenApp(app, port) {
    return new Promise((resolve, reject) => {
        let settled = false
        const server = app.listen(port, () => {
            if (settled) return
            settled = true
            server.removeListener('error', onError)
            resolve(server)
        })
        const onError = error => {
            if (settled) return
            settled = true
            reject(error)
        }
        server.once('error', onError)
    })
}

function closeServer(server) {
    if (!server || typeof server.close !== 'function') return Promise.resolve()

    return new Promise(resolve => {
        try {
            server.close(() => resolve())
        } catch (_error) {
            resolve()
        }
    })
}

async function main(options = {}) {
    const processObject = options.process || process
    const environment = options.env ?? processObject.env ?? process.env
    const loadEnvironment = options.loadEnvironment || (() => dotenv.config())
    const loadConfiguration = options.loadConfig || loadConfig
    const createRuntime = options.createQueueRuntime || createQueueRuntime
    const createLocal = options.createLocalRuntime || createLocalRuntime
    const createApplication = options.createApp || createApp
    const createHealth = options.createHealthState || createHealthState
    const createTracker = options.createRequestTracker || createRequestTracker
    const createStructuredLogger = options.createLogger || createLogger
    const createMetrics = options.createRequestMetrics || createRequestMetrics
    const listen = options.listen || listenApp
    const installShutdown = options.installLifecycle || installLifecycle
    let logger = options.logger || null
    let metrics = options.metrics || null

    let runtime = null
    let server = null
    let health = options.health || null
    let requestTracker = options.requestTracker || null
    let lifecycle = null
    let listenStarted = false
    let serverPublished = false
    let resolveServerRendezvous
    const serverRendezvous = new Promise(resolve => {
        resolveServerRendezvous = resolve
    })

    function publishServer(value) {
        if (serverPublished) return
        serverPublished = true
        resolveServerRendezvous(value)
    }

    async function attemptCleanup(operation) {
        try {
            await Promise.resolve(operation())
        } catch (_error) {
            // Startup cleanup must preserve the original outcome.
        }
    }

    async function disposeLifecycle() {
        await attemptCleanup(() => lifecycle?.dispose?.())
    }

    function isStartupInterrupted() {
        return lifecycle?.isShuttingDown?.() === true
    }

    async function stopInterruptedStartup() {
        publishServer(server)
        if (server !== null) {
            await attemptCleanup(() => health?.setHttpStarted?.(false))
        }
        if (typeof lifecycle?.shutdown === 'function') {
            await Promise.resolve(lifecycle.shutdown('startup'))
        } else {
            await attemptCleanup(() => closeServer(server))
            await attemptCleanup(() => runtime?.close?.())
        }
        await disposeLifecycle()
    }

    try {
        await Promise.resolve(loadEnvironment())
        const config = loadConfiguration(environment)
        if (logger === null) {
            logger = createStructuredLogger({ pod: environment.HOSTNAME || 'unknown' })
        }
        if (metrics === null) metrics = createMetrics()
        if (health === null) {
            health = createHealth({
                getRuntimeSnapshot: () => runtime?.snapshot?.() ?? null,
            })
        }
        if (requestTracker === null) requestTracker = createTracker()
        // One process without Redis: in-process admission bounded by
        // BROWSER_LIMIT. The queue runtime is used whenever the queue is
        // enabled (REDIS_HOST set, or QUEUE_ENABLED=true).
        const runtimeOptions = {
            config,
            browserRetryDelayMs: config.browser?.retryDelayMs,
            logger,
            metrics,
        }
        runtime = config.queue?.enabled === false
            ? createLocal(runtimeOptions)
            : createRuntime(runtimeOptions)
        lifecycle = typeof installShutdown === 'function'
            ? await Promise.resolve(installShutdown({
                process: processObject,
                getServer: () => (listenStarted ? serverRendezvous : null),
                runtime,
                health,
                requestTracker,
                graceMs: SHUTDOWN_GRACE_MS,
                logger,
                metrics,
            }))
            : null
        if (isStartupInterrupted()) {
            await stopInterruptedStartup()
            return null
        }
        await runtime.start()
        if (isStartupInterrupted()) {
            await stopInterruptedStartup()
            return null
        }

        const app = createApplication({
            config,
            producer: runtime.producer,
            health,
            metrics,
            logger,
            requestTracker,
        })
        listenStarted = true
        server = await listen(app, config.port)
        publishServer(server)
        if (isStartupInterrupted()) {
            await stopInterruptedStartup()
            return null
        }
        server.requestTimeout = REQUEST_TIMEOUT_MS
        health?.setHttpStarted?.(true)

        return {
            app,
            config,
            health,
            lifecycle,
            logger,
            metrics,
            requestTracker,
            runtime,
            server,
        }
    } catch (error) {
        publishServer(server)
        await attemptCleanup(() => health?.setHttpStarted?.(false))
        if (typeof lifecycle?.shutdown === 'function') {
            await attemptCleanup(() => lifecycle.shutdown('startup-failure'))
        } else {
            await attemptCleanup(() => closeServer(server))
            await attemptCleanup(() => runtime?.close?.())
        }
        await disposeLifecycle()
        throw error
    }
}

if (require.main === module) {
    void main().catch(() => {
        console.error('Application startup failed')
        process.exitCode = 1
    })
}

module.exports = { main }
