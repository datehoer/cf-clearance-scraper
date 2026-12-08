const { createHealthState } = require('../src/module/healthState')

function readyRuntime(overrides = {}) {
    return {
        ready: true,
        started: true,
        browserReady: true,
        queueReady: true,
        queueEventsReady: true,
        workerReady: true,
        redis: {
            connected: true,
            accepting: true,
            usedMemoryBytes: 10,
            maxMemoryBytes: 100,
            maxMemoryPolicy: 'noeviction',
            utilizationPercent: 10,
        },
        ...overrides,
    }
}

test('liveness stays true when Redis, browser, and queue dependencies are unavailable', () => {
    let runtime = readyRuntime()
    const health = createHealthState({ getRuntimeSnapshot: () => runtime })
    health.setHttpStarted(true)

    runtime = readyRuntime({
        ready: false,
        browserReady: false,
        queueReady: false,
        queueEventsReady: false,
        workerReady: false,
        redis: { connected: false, accepting: false },
    })

    expect(health.isLive()).toBe(true)
    expect(health.isStarted()).toBe(false)
    expect(health.isReady()).toBe(false)
})

test.each([
    ['HTTP server', health => health.setHttpStarted(false)],
    ['runtime startup', (_health, runtime) => { runtime.started = false }],
    ['producer Redis', (_health, runtime) => { runtime.redis.connected = false }],
    ['Queue', (_health, runtime) => { runtime.queueReady = false }],
    ['QueueEvents', (_health, runtime) => { runtime.queueEventsReady = false }],
])('startup remains false until %s is initialized', (_name, makeUnavailable) => {
    const runtime = readyRuntime()
    const health = createHealthState({ getRuntimeSnapshot: () => runtime })
    health.setHttpStarted(true)
    makeUnavailable(health, runtime)

    expect(health.isStarted()).toBe(false)
})

test('browser worker readiness is diagnostic and does not block VM service readiness', () => {
    const runtime = readyRuntime({ browserReady: false, workerReady: false })
    const health = createHealthState({ getRuntimeSnapshot: () => runtime })
    health.setHttpStarted(true)

    expect(health.isStarted()).toBe(true)
    expect(health.isReady()).toBe(true)
    expect(health.snapshot().runtime).toMatchObject({
        browserReady: false,
        workerReady: false,
    })
})

test('readiness is dynamic, ignores Redis high-water admission, and stops immediately when draining', () => {
    const runtime = readyRuntime({
        redis: {
            connected: true,
            accepting: false,
            usedMemoryBytes: 90,
            maxMemoryBytes: 100,
            maxMemoryPolicy: 'noeviction',
            utilizationPercent: 90,
        },
    })
    const health = createHealthState({ getRuntimeSnapshot: () => runtime })

    expect(health.isReady()).toBe(false)
    health.setHttpStarted(true)
    expect(health.isStarted()).toBe(true)
    expect(health.isReady()).toBe(true)

    runtime.ready = false
    expect(health.isReady()).toBe(false)
    runtime.ready = true
    expect(health.isReady()).toBe(true)

    health.startDraining()
    health.startDraining()
    expect(health.isLive()).toBe(true)
    expect(health.isStarted()).toBe(true)
    expect(health.isReady()).toBe(false)
})

test('snapshot exposes only safe dependency diagnostics and tolerates provider failures', () => {
    let shouldThrow = false
    const runtime = readyRuntime({
        redis: {
            connected: true,
            accepting: false,
            usedMemoryBytes: 90,
            maxMemoryBytes: 100,
            maxMemoryPolicy: 'noeviction',
            utilizationPercent: 90,
            host: 'redis.internal',
            password: 'redis-secret',
            encryptionKey: 'key-secret',
        },
        redisHost: 'redis.internal',
        encryptionKey: 'key-secret',
        unknown: 'not-diagnostic',
    })
    const health = createHealthState({
        getRuntimeSnapshot: () => {
            if (shouldThrow) throw new Error('redis.internal key-secret')
            return runtime
        },
    })
    health.setHttpStarted(true)

    expect(health.snapshot()).toEqual({
        live: true,
        started: true,
        ready: true,
        draining: false,
        httpStarted: true,
        runtime: {
            ready: true,
            started: true,
            browserReady: true,
            queueReady: true,
            queueEventsReady: true,
            workerReady: true,
            redis: {
                connected: true,
                accepting: false,
                usedMemoryBytes: 90,
                maxMemoryBytes: 100,
                maxMemoryPolicy: 'noeviction',
                utilizationPercent: 90,
            },
        },
    })
    expect(JSON.stringify(health.snapshot())).not.toMatch(/redis\.internal|secret/u)

    shouldThrow = true
    expect(health.snapshot()).toEqual({
        live: true,
        started: false,
        ready: false,
        draining: false,
        httpStarted: true,
        runtime: {
            ready: false,
            started: false,
            browserReady: false,
            queueReady: false,
            queueEventsReady: false,
            workerReady: false,
            redis: { connected: false, accepting: false },
        },
    })
})
