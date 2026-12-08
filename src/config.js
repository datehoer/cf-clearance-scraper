const LEGACY_ENV_NAMES = ['browserLimit', 'timeOut', 'queueTimeout', 'authToken', 'clientKey']

function integer(env, name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    const rawValue = env[name] ?? fallback
    const value = Number(rawValue)
    if (String(rawValue).trim() === '' || !Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
}

function boolean(env, name, fallback) {
    const raw = env[name]
    if (raw === undefined || String(raw).trim() === '') return fallback
    const value = String(raw).trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(value)) return true
    if (['0', 'false', 'no', 'off'].includes(value)) return false
    throw new Error(`${name} must be a boolean`)
}

function loadConfig(env = process.env) {
    for (const name of LEGACY_ENV_NAMES) {
        if (Object.prototype.hasOwnProperty.call(env, name)) {
            throw new Error(`Unsupported legacy environment variable: ${name}`)
        }
    }
    // The distributed queue is opt-in: it needs REDIS_HOST. Without it the
    // service runs a single process with in-process admission (no Redis, no
    // cross-replica fairness). QUEUE_ENABLED forces either mode explicitly.
    const queueEnabled = boolean(env, 'QUEUE_ENABLED', Boolean(env.REDIS_HOST))
    if (queueEnabled && !env.REDIS_HOST) {
        throw new Error('REDIS_HOST is required when QUEUE_ENABLED is true')
    }
    const encodedEncryptionKey = env.QUEUE_ENCRYPTION_KEY || ''
    let encryptionKey = null
    if (queueEnabled) {
        encryptionKey = Buffer.from(encodedEncryptionKey, 'base64')
        if (encryptionKey.length !== 32 || encryptionKey.toString('base64') !== encodedEncryptionKey) {
            throw new Error('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
        }
    }
    const queueWaitMs = integer(env, 'QUEUE_WAIT_TIMEOUT_MS', 110000)
    const browserMs = integer(env, 'BROWSER_TIMEOUT_MS', 120000)
    const browserCleanupMs = integer(env, 'BROWSER_CLEANUP_TIMEOUT_MS', 10000)
    const requestMs = integer(env, 'REQUEST_DEADLINE_MS', 250000)
    const sourceRequestMs = integer(env, 'SOURCE_REQUEST_DEADLINE_MS', 150000)
    const sourceQueueWaitMs = integer(env, 'SOURCE_QUEUE_WAIT_TIMEOUT_MS', 10000)
    if (queueWaitMs + browserMs >= requestMs) {
        throw new Error('QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS must be less than REQUEST_DEADLINE_MS')
    }
    const workerConcurrency = integer(env, 'WORKER_CONCURRENCY', 1)
    const sourceReservedSlots = integer(env, 'SOURCE_RESERVED_SLOTS', workerConcurrency === 1 ? 0 : 1, {
        min: workerConcurrency === 1 ? 0 : 1, max: workerConcurrency - 1,
    })
    const queueName = env.QUEUE_NAME || 'cf-clearance-scraper-v1'
    if (queueName.includes(':')) throw new Error('QUEUE_NAME must not contain :')
    if ((env.RESULT_COMPRESSION || 'gzip') !== 'gzip') throw new Error('RESULT_COMPRESSION must be gzip')
    return Object.freeze({
        port: integer(env, 'PORT', 3000, { max: 65535 }),
        clientKey: env.CLIENT_KEY || null,
        authToken: env.AUTH_TOKEN || null,
        redis: {
            host: queueEnabled ? env.REDIS_HOST : null,
            port: integer(env, 'REDIS_PORT', 6379, { max: 65535 }),
            db: integer(env, 'REDIS_DB', 5, { min: 0, max: 15 }),
            rejectPercent: integer(env, 'REDIS_MEMORY_REJECT_PERCENT', 85, { max: 100 }),
        },
        queue: {
            enabled: queueEnabled,
            prefix: env.QUEUE_PREFIX || 'cfcs', name: queueName,
            workerConcurrency, sourceReservedSlots,
            vmWorkerConcurrency: integer(env, 'VM_WORKER_CONCURRENCY', 2),
            cfsolveWorkerConcurrency: integer(env, 'CFSOLVE_WORKER_CONCURRENCY', 1),
            maxWaiting: integer(env, 'QUEUE_MAX_WAITING', 100),
            attempts: integer(env, 'JOB_ATTEMPTS', 2),
            backoffMs: integer(env, 'JOB_BACKOFF_MS', 1000),
        },
        timeouts: { queueWaitMs, browserMs, browserCleanupMs, requestMs, sourceRequestMs, sourceQueueWaitMs },
        result: {
            ttlSeconds: integer(env, 'RESULT_TTL_SECONDS', 60),
            maxBytes: integer(env, 'MAX_RESULT_BYTES', 10485760),
            compression: 'gzip',
        },
        browser: {
            // In-process mode is bounded by BROWSER_LIMIT instead of worker slots.
            limit: integer(env, 'BROWSER_LIMIT', 4, { max: 100 }),
            retryDelayMs: integer(env, 'BROWSER_RETRY_DELAY_MS', 3000),
            recycleMaxJobs: integer(env, 'BROWSER_RECYCLE_MAX_JOBS', 10),
            recycleHeapUsedBytes: integer(
                env,
                'BROWSER_RECYCLE_HEAP_USED_BYTES',
                256 * 1024 * 1024,
            ),
        },
        encryptionKey,
    })
}

module.exports = { LEGACY_ENV_NAMES, loadConfig }
