const INITIAL_STATE = Object.freeze({
    connected: false,
    accepting: false,
    usedMemoryBytes: null,
    maxMemoryBytes: null,
    maxMemoryPolicy: null,
    utilizationPercent: null,
})

function parseMemoryInfo(info) {
    if (typeof info !== 'string') throw new TypeError('Redis INFO memory response must be text')

    const fields = Object.create(null)
    for (const line of info.split(/\r?\n/u)) {
        const separator = line.indexOf(':')
        if (separator < 1) continue
        fields[line.slice(0, separator)] = line.slice(separator + 1).trim()
    }

    const usedMemoryBytes = Number(fields.used_memory)
    const maxMemoryBytes = Number(fields.maxmemory)
    if (!Number.isFinite(usedMemoryBytes) || usedMemoryBytes < 0
        || !Number.isFinite(maxMemoryBytes) || maxMemoryBytes < 0) {
        throw new Error('Redis INFO memory response is missing valid memory values')
    }

    const utilizationPercent = maxMemoryBytes === 0
        ? null
        : Math.round((usedMemoryBytes / maxMemoryBytes) * 10000) / 100

    return {
        usedMemoryBytes,
        maxMemoryBytes,
        maxMemoryPolicy: fields.maxmemory_policy || null,
        utilizationPercent,
    }
}

function createRedisHealth({
    redis,
    rejectPercent,
    pollIntervalMs = 5000,
    metrics,
    logger,
}) {
    if (!redis || typeof redis.info !== 'function') {
        throw new TypeError('redis.info must be a function')
    }
    if (!Number.isFinite(rejectPercent) || rejectPercent < 0 || rejectPercent > 100) {
        throw new TypeError('rejectPercent must be between 0 and 100')
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
        throw new TypeError('pollIntervalMs must be greater than zero')
    }

    let state = { ...INITIAL_STATE }
    let running = false
    let generation = 0
    let pollTimer = null
    let startPromise = null

    function safely(operation) {
        try {
            operation()
        } catch (_error) {
            // Observability failures must not affect Redis admission state.
        }
    }

    function isCurrent(runGeneration) {
        return running && generation === runGeneration
    }

    async function check(runGeneration) {
        try {
            const memory = parseMemoryInfo(await redis.info('memory'))
            if (!isCurrent(runGeneration)) return
            state = {
                connected: true,
                accepting: memory.maxMemoryBytes === 0
                    || (memory.usedMemoryBytes / memory.maxMemoryBytes) * 100 < rejectPercent,
                ...memory,
            }
            safely(() => metrics?.setRedisMemoryRatio?.(
                memory.utilizationPercent === null ? 0 : memory.utilizationPercent / 100,
            ))
        } catch (error) {
            if (!isCurrent(runGeneration)) return
            state = {
                ...state,
                connected: false,
                accepting: false,
            }
            safely(() => metrics?.redisConnectionError?.())
            safely(() => logger?.error?.({
                event: 'redis_health_check_failed',
                outcome: 'failure',
                error,
            }))
        }
    }

    function schedule(runGeneration) {
        if (!isCurrent(runGeneration)) return
        pollTimer = setTimeout(() => {
            pollTimer = null
            void poll(runGeneration)
        }, pollIntervalMs)
    }

    async function poll(runGeneration) {
        if (!isCurrent(runGeneration)) return
        await check(runGeneration)
        schedule(runGeneration)
    }

    function start() {
        if (running) return startPromise || Promise.resolve()

        running = true
        const runGeneration = ++generation
        startPromise = check(runGeneration).then(() => {
            schedule(runGeneration)
        })
        return startPromise
    }

    function stop() {
        if (!running && pollTimer === null) return
        running = false
        generation += 1
        if (pollTimer !== null) {
            clearTimeout(pollTimer)
            pollTimer = null
        }
        startPromise = null
    }

    function isConnected() {
        return state.connected
    }

    function isAccepting() {
        return state.accepting
    }

    function snapshot() {
        return { ...state }
    }

    return { start, stop, isConnected, isAccepting, snapshot }
}

module.exports = { createRedisHealth }
