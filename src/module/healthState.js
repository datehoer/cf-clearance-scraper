const SAFE_REDIS_FIELDS = Object.freeze([
    'connected',
    'accepting',
    'usedMemoryBytes',
    'maxMemoryBytes',
    'maxMemoryPolicy',
    'utilizationPercent',
])

function unavailableRuntime() {
    return {
        ready: false,
        started: false,
        browserReady: false,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
        redis: { connected: false, accepting: false },
    }
}

function safeRuntimeSnapshot(getRuntimeSnapshot) {
    let source
    try {
        source = getRuntimeSnapshot()
    } catch (_error) {
        return unavailableRuntime()
    }

    if (!source || typeof source !== 'object') return unavailableRuntime()

    const redisSource = source.redis && typeof source.redis === 'object'
        ? source.redis
        : {}
    const redis = {
        connected: redisSource.connected === true,
        accepting: redisSource.accepting === true,
    }
    for (const field of SAFE_REDIS_FIELDS.slice(2)) {
        const value = redisSource[field]
        if (value === null || typeof value === 'number' || typeof value === 'string') {
            redis[field] = value
        }
    }

    return {
        ready: source.ready === true,
        started: source.started === true,
        browserReady: source.browserReady === true,
        queueReady: source.queueReady === true,
        queueEventsReady: source.queueEventsReady === true,
        workerReady: source.workerReady === true,
        redis,
    }
}

function runtimeStarted(runtime) {
    return runtime.started
        && runtime.browserReady
        && runtime.queueReady
        && runtime.queueEventsReady
        && runtime.workerReady
        && runtime.redis.connected
}

function createHealthState({ getRuntimeSnapshot = () => null } = {}) {
    const readRuntime = typeof getRuntimeSnapshot === 'function'
        ? getRuntimeSnapshot
        : () => null
    let httpStarted = false
    let draining = false

    function setHttpStarted(started) {
        httpStarted = started === true
    }

    function startDraining() {
        draining = true
    }

    function isLive() {
        return true
    }

    function isStarted() {
        return httpStarted && runtimeStarted(safeRuntimeSnapshot(readRuntime))
    }

    function isReady() {
        const runtime = safeRuntimeSnapshot(readRuntime)
        return httpStarted
            && !draining
            && runtimeStarted(runtime)
            && runtime.ready
    }

    function snapshot() {
        const runtime = safeRuntimeSnapshot(readRuntime)
        const started = httpStarted && runtimeStarted(runtime)
        return {
            live: true,
            started,
            ready: started && !draining && runtime.ready,
            draining,
            httpStarted,
            runtime,
        }
    }

    return {
        setHttpStarted,
        startDraining,
        isLive,
        isStarted,
        isReady,
        snapshot,
    }
}

module.exports = { createHealthState }
