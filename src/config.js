const LEGACY_ENV = Object.freeze({
    browserLimit: 'BROWSER_LIMIT',
    timeOut: 'BROWSER_TIMEOUT_MS',
    authToken: 'AUTH_TOKEN',
    clientKey: 'CLIENT_KEY',
})

function read(env, name, legacyName) {
    if (env[name] !== undefined && env[name] !== '') return env[name]
    if (legacyName && env[legacyName] !== undefined && env[legacyName] !== '') {
        return env[legacyName]
    }
    return undefined
}

function integer(env, name, fallback, options = {}) {
    const { legacyName, min = 1, max = Number.MAX_SAFE_INTEGER } = options
    const raw = read(env, name, legacyName)
    const value = raw === undefined ? fallback : Number(raw)
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
}

function boolean(env, name, fallback = false) {
    const raw = read(env, name)
    if (raw === undefined) return fallback
    const normalized = String(raw).trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false
    throw new Error(`${name} must be a boolean`)
}

// Distributed (Redis/BullMQ) settings. The queue is opt-in: leave REDIS_HOST
// unset to keep the original single-process in-memory execution path.
const QUEUE_DEFAULTS = Object.freeze({
    name: 'cf-clearance-scraper-v1',
    prefix: 'cfcs',
    workerConcurrency: 6,
    maxWaiting: 100,
    attempts: 2,
    backoffMs: 1000,
    queueWaitMs: 110000,
    requestDeadlineMs: 175000,
    resultTtlSeconds: 60,
    maxResultBytes: 10485760,
    redisPort: 6379,
    redisDb: 5,
    rejectPercent: 85,
})

function optionalEncryptionKey(env, queueEnabled) {
    const encoded = env.QUEUE_ENCRYPTION_KEY || ''
    if (!queueEnabled) {
        if (!encoded) return null
        // Validate if provided even when the queue is disabled.
    }
    const key = Buffer.from(encoded, 'base64')
    if (key.length !== 32 || key.toString('base64') !== encoded) {
        throw new Error('QUEUE_ENCRYPTION_KEY must decode to 32 bytes (base64)')
    }
    return key
}

function loadConfig(env = process.env) {
    const development = env.NODE_ENV === 'development' || env.NODE_ENV === 'test'
    const clientKey = read(env, 'CLIENT_KEY', 'clientKey') || null
    const authToken = read(env, 'AUTH_TOKEN', 'authToken') || null
    const allowUnauthenticated = boolean(env, 'ALLOW_UNAUTHENTICATED', development)

    if (!allowUnauthenticated && !clientKey && !authToken) {
        throw new Error(
            'Authentication is required; set CLIENT_KEY or AUTH_TOKEN, or explicitly set ALLOW_UNAUTHENTICATED=true',
        )
    }

    const queueEnabled = Boolean(String(env.REDIS_HOST || '').trim())
    const queueName = env.QUEUE_NAME || QUEUE_DEFAULTS.name
    if (queueName.includes(':')) throw new Error('QUEUE_NAME must not contain :')
    const compression = env.RESULT_COMPRESSION || 'gzip'
    if (compression !== 'gzip') throw new Error('RESULT_COMPRESSION must be gzip')

    const browserMs = integer(env, 'BROWSER_TIMEOUT_MS', 60000, {
        legacyName: 'timeOut',
        max: 600000,
    })
    const queueWaitMs = integer(env, 'QUEUE_WAIT_TIMEOUT_MS', QUEUE_DEFAULTS.queueWaitMs)
    const requestMs = integer(env, 'REQUEST_DEADLINE_MS', QUEUE_DEFAULTS.requestDeadlineMs)
    // Upper bound for one native cfsolve source attempt, including browser
    // fallback arbitration. The effective deadline is min(source, request).
    const sourceRequestMs = integer(env, 'SOURCE_REQUEST_DEADLINE_MS', 150000, { max: 600000 })
    // Source jobs wait less than token jobs: they are retried by callers.
    const sourceQueueWaitMs = integer(env, 'SOURCE_QUEUE_WAIT_TIMEOUT_MS', 10000, { max: 600000 })
    const workerConcurrency = integer(env, 'WORKER_CONCURRENCY', QUEUE_DEFAULTS.workerConcurrency, { max: 100 })
    const sourceReservedSlots = integer(env, 'SOURCE_RESERVED_SLOTS',
        workerConcurrency === 1 ? 0 : 1, {
            min: workerConcurrency === 1 ? 0 : 1,
            max: Math.max(0, workerConcurrency - 1),
        })
    if (queueEnabled && queueWaitMs + browserMs >= requestMs) {
        throw new Error(
            'QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS must be less than REQUEST_DEADLINE_MS',
        )
    }

    return Object.freeze({
        port: integer(env, 'PORT', 3000, { max: 65535 }),
        host: read(env, 'HOST') || '0.0.0.0',
        browserLimit: integer(env, 'BROWSER_LIMIT', 20, {
            legacyName: 'browserLimit',
            max: 100,
        }),
        browserTimeoutMs: browserMs,
        browserRetryDelayMs: integer(env, 'BROWSER_RETRY_DELAY_MS', 3000, {
            max: 60000,
        }),
        browserStartTimeoutMs: integer(env, 'BROWSER_START_TIMEOUT_MS', 30000, {
            max: 180000,
        }),
        browserMaxStartAttempts: integer(env, 'BROWSER_MAX_START_ATTEMPTS', 3, {
            max: 20,
        }),
        shutdownGraceMs: integer(env, 'SHUTDOWN_GRACE_MS', 15000, {
            max: 120000,
        }),
        trustProxyHops: integer(env, 'TRUST_PROXY_HOPS', 0, {
            min: 0,
            max: 10,
        }),
        clientKey,
        authToken,
        auditHashKey: read(env, 'AUDIT_HASH_KEY') || null,
        allowUnauthenticated,
        queue: Object.freeze({
            enabled: queueEnabled,
            prefix: env.QUEUE_PREFIX || QUEUE_DEFAULTS.prefix,
            name: queueName,
            workerConcurrency,
            // Source (job-board) jobs keep at least one slot so a token backlog
            // cannot starve them. With a single worker no slot can be reserved.
            sourceReservedSlots,
            maxWaiting: integer(env, 'QUEUE_MAX_WAITING', QUEUE_DEFAULTS.maxWaiting, { min: 0 }),
            attempts: integer(env, 'JOB_ATTEMPTS', QUEUE_DEFAULTS.attempts, { max: 10 }),
            backoffMs: integer(env, 'JOB_BACKOFF_MS', QUEUE_DEFAULTS.backoffMs, { min: 0, max: 60000 }),
            // Native cfsolve jobs run in bounded worker-local slots, separate
            // from browser (BullMQ) capacity.
            cfsolveWorkerConcurrency: integer(env, 'CFSOLVE_WORKER_CONCURRENCY', 1, { max: 100 }),
            // AWS WAF VM jobs run in a bounded child process, separate from
            // browser and cfsolve capacity.
            vmWorkerConcurrency: integer(env, 'VM_WORKER_CONCURRENCY', 2, { max: 100 }),
        }),
        redis: Object.freeze({
            host: queueEnabled ? String(env.REDIS_HOST).trim() : null,
            port: integer(env, 'REDIS_PORT', QUEUE_DEFAULTS.redisPort, { max: 65535 }),
            db: integer(env, 'REDIS_DB', QUEUE_DEFAULTS.redisDb, { min: 0, max: 15 }),
            rejectPercent: integer(env, 'REDIS_MEMORY_REJECT_PERCENT', QUEUE_DEFAULTS.rejectPercent, { max: 100 }),
        }),
        timeouts: Object.freeze({
            queueWaitMs,
            browserMs,
            requestMs,
            sourceRequestMs,
            sourceQueueWaitMs,
        }),
        result: Object.freeze({
            ttlSeconds: integer(env, 'RESULT_TTL_SECONDS', QUEUE_DEFAULTS.resultTtlSeconds, { max: 3600 }),
            maxBytes: integer(env, 'MAX_RESULT_BYTES', QUEUE_DEFAULTS.maxResultBytes),
            compression,
        }),
        browser: Object.freeze({
            retryDelayMs: integer(env, 'BROWSER_RETRY_DELAY_MS', 3000, { max: 60000 }),
        }),
        encryptionKey: optionalEncryptionKey(env, queueEnabled),
    })
}

module.exports = {
    LEGACY_ENV,
    QUEUE_DEFAULTS,
    boolean,
    integer,
    loadConfig,
}
