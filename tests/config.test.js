const { loadConfig } = require('../src/config')

const key = Buffer.alloc(32, 7).toString('base64')
const validEnv = overrides => ({
    PORT: '3000', REDIS_HOST: '127.0.0.1', REDIS_PORT: '6379', REDIS_DB: '5',
    QUEUE_PREFIX: 'cfcs', QUEUE_NAME: 'cf-clearance-scraper-v1',
    WORKER_CONCURRENCY: '6', VM_WORKER_CONCURRENCY: '2', QUEUE_MAX_WAITING: '100',
    QUEUE_WAIT_TIMEOUT_MS: '110000', BROWSER_TIMEOUT_MS: '60000',
    REQUEST_DEADLINE_MS: '175000', JOB_ATTEMPTS: '2', JOB_BACKOFF_MS: '1000',
    RESULT_TTL_SECONDS: '60', MAX_RESULT_BYTES: '10485760',
    RESULT_COMPRESSION: 'gzip', REDIS_MEMORY_REJECT_PERCENT: '85',
    QUEUE_ENCRYPTION_KEY: key, ...overrides,
})

const numericEnvNames = [
    'PORT',
    'REDIS_PORT',
    'REDIS_DB',
    'REDIS_MEMORY_REJECT_PERCENT',
    'WORKER_CONCURRENCY',
    'SOURCE_RESERVED_SLOTS',
    'VM_WORKER_CONCURRENCY',
    'CFSOLVE_WORKER_CONCURRENCY',
    'QUEUE_MAX_WAITING',
    'QUEUE_WAIT_TIMEOUT_MS',
    'BROWSER_TIMEOUT_MS',
    'BROWSER_CLEANUP_TIMEOUT_MS',
    'REQUEST_DEADLINE_MS',
    'SOURCE_REQUEST_DEADLINE_MS',
    'SOURCE_QUEUE_WAIT_TIMEOUT_MS',
    'JOB_ATTEMPTS',
    'JOB_BACKOFF_MS',
    'RESULT_TTL_SECONDS',
    'MAX_RESULT_BYTES',
    'BROWSER_RETRY_DELAY_MS',
    'BROWSER_RECYCLE_MAX_JOBS',
    'BROWSER_RECYCLE_HEAP_USED_BYTES',
]

test('loads approved defaults', () => {
    expect(loadConfig(validEnv())).toMatchObject({
        port: 3000,
        redis: { host: '127.0.0.1', port: 6379, db: 5, rejectPercent: 85 },
        queue: {
            enabled: true,
            name: 'cf-clearance-scraper-v1', workerConcurrency: 6,
            vmWorkerConcurrency: 2, maxWaiting: 100,
        },
        timeouts: {
            queueWaitMs: 110000,
            browserMs: 60000,
            browserCleanupMs: 10000,
            requestMs: 175000,
            sourceRequestMs: 150000,
            sourceQueueWaitMs: 10000,
        },
        browser: {
            limit: 4,
            retryDelayMs: 3000,
            recycleMaxJobs: 10,
            recycleHeapUsedBytes: 268435456,
        },
    })
})

test('loads the complete default configuration from the minimal environment', () => {
    expect(loadConfig({ REDIS_HOST: '127.0.0.1', QUEUE_ENCRYPTION_KEY: key })).toEqual({
        port: 3000,
        clientKey: null,
        authToken: null,
        redis: {
            host: '127.0.0.1',
            port: 6379,
            db: 5,
            rejectPercent: 85,
        },
        queue: {
            enabled: true,
            prefix: 'cfcs',
            name: 'cf-clearance-scraper-v1',
            workerConcurrency: 1,
            sourceReservedSlots: 0,
            vmWorkerConcurrency: 2,
            cfsolveWorkerConcurrency: 1,
            maxWaiting: 100,
            attempts: 2,
            backoffMs: 1000,
        },
        timeouts: {
            queueWaitMs: 110000,
            browserMs: 120000,
            browserCleanupMs: 10000,
            requestMs: 250000,
            sourceRequestMs: 150000,
            sourceQueueWaitMs: 10000,
        },
        result: {
            ttlSeconds: 60,
            maxBytes: 10485760,
            compression: 'gzip',
        },
        browser: {
            limit: 4,
            retryDelayMs: 3000,
            recycleMaxJobs: 10,
            recycleHeapUsedBytes: 268435456,
        },
        encryptionKey: Buffer.alloc(32, 7),
    })
})

test('loads a custom positive browser retry delay', () => {
    expect(loadConfig(validEnv({ BROWSER_RETRY_DELAY_MS: '4500' })).browser)
        .toEqual({
            limit: 4,
            retryDelayMs: 4500,
            recycleMaxJobs: 10,
            recycleHeapUsedBytes: 268435456,
        })
})

test('keeps the distributed queue opt-in through REDIS_HOST', () => {
    // Without REDIS_HOST the service runs a single in-process runtime.
    const local = loadConfig(validEnv({ REDIS_HOST: undefined, QUEUE_ENCRYPTION_KEY: undefined }))
    expect(local.queue.enabled).toBe(false)
    expect(local.redis.host).toBeNull()
    expect(local.encryptionKey).toBeNull()

    // The queue can also be forced, but then it needs its host.
    expect(() => loadConfig(validEnv({ REDIS_HOST: undefined, QUEUE_ENABLED: 'true' })))
        .toThrow('REDIS_HOST is required when QUEUE_ENABLED is true')
    expect(loadConfig(validEnv({ QUEUE_ENABLED: 'false' })).queue.enabled).toBe(false)

    // Enabling the queue still requires a key.
    expect(() => loadConfig(validEnv({ QUEUE_ENCRYPTION_KEY: undefined })))
        .toThrow('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
})

test.each(['browserLimit', 'timeOut', 'queueTimeout', 'authToken', 'clientKey'])(
    'rejects legacy variable %s',
    name => expect(() => loadConfig(validEnv({ [name]: '1' })))
        .toThrow(`Unsupported legacy environment variable: ${name}`),
)

test('validates the timeout budget', () => {
    expect(() => loadConfig(validEnv({ REQUEST_DEADLINE_MS: '170000' })))
        .toThrow('QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS must be less than REQUEST_DEADLINE_MS')
})

test.each(numericEnvNames.flatMap(name => [[name, ''], [name, '   ']]))(
    'rejects empty numeric value %s=%j',
    (name, value) => expect(() => loadConfig(validEnv({ [name]: value })))
        .toThrow(`${name} must be an integer`),
)

test.each([
    ['PORT', '03000', config => config.port, 3000],
    ['REDIS_PORT', '+6379', config => config.redis.port, 6379],
    ['REDIS_DB', '5.0', config => config.redis.db, 5],
    ['WORKER_CONCURRENCY', '6e0', config => config.queue.workerConcurrency, 6],
    ['VM_WORKER_CONCURRENCY', '+2', config => config.queue.vmWorkerConcurrency, 2],
])('accepts Number-compatible integer value %s=%s', (name, value, select, expected) => {
    expect(select(loadConfig(validEnv({ [name]: value })))).toBe(expected)
})

test.each([
    ['PORT', '0'],
    ['PORT', '65536'],
    ['REDIS_DB', '-1'],
    ['REDIS_DB', '16'],
    ['REDIS_MEMORY_REJECT_PERCENT', '101'],
    ['BROWSER_RETRY_DELAY_MS', '0'],
    ['BROWSER_RETRY_DELAY_MS', '-1'],
    ['BROWSER_RETRY_DELAY_MS', '1.5'],
])('enforces numeric bounds for %s=%s', (name, value) => {
    expect(() => loadConfig(validEnv({ [name]: value })))
        .toThrow(`${name} must be an integer`)
})

test('rejects queue names containing a colon', () => {
    expect(() => loadConfig(validEnv({ QUEUE_NAME: 'cfcs:jobs' })))
        .toThrow('QUEUE_NAME must not contain :')
})

test('rejects unsupported result compression', () => {
    expect(() => loadConfig(validEnv({ RESULT_COMPRESSION: 'brotli' })))
        .toThrow('RESULT_COMPRESSION must be gzip')
})

test('requires a 32-byte encryption key', () => {
    expect(() => loadConfig(validEnv({ QUEUE_ENCRYPTION_KEY: 'bad' })))
        .toThrow('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
})

test('requires the encryption key to use canonical Base64', () => {
    expect(() => loadConfig(validEnv({ QUEUE_ENCRYPTION_KEY: `${key}!` })))
        .toThrow('QUEUE_ENCRYPTION_KEY must decode to 32 bytes')
})


test('reserves one source slot by default without reducing total concurrency', () => {
    expect(loadConfig(validEnv()).queue).toMatchObject({ workerConcurrency: 6, sourceReservedSlots: 1 })
    expect(loadConfig(validEnv({ SOURCE_RESERVED_SLOTS: '2' })).queue.sourceReservedSlots).toBe(2)
})
test.each(['0', '6', '-1', '1.5'])('rejects an unusable source reservation %s', value => {
    expect(() => loadConfig(validEnv({ SOURCE_RESERVED_SLOTS: value }))).toThrow('SOURCE_RESERVED_SLOTS')
})
