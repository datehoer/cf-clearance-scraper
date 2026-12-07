const { createRedisHealth } = require('../src/queue/redisHealth')

const LOW_MEMORY_INFO = `# Memory
used_memory:17000000000
maxmemory:48000000000
maxmemory_policy:allkeys-lru
`

const HIGH_MEMORY_INFO = `# Memory
used_memory:43200000000
maxmemory:48000000000
maxmemory_policy:allkeys-lru
`

function deferred() {
    let resolve
    let reject
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

afterEach(() => {
    jest.useRealTimers()
})

test('reports Redis memory health and rounds utilization to two decimal places', async () => {
    const redis = { info: jest.fn().mockResolvedValue(LOW_MEMORY_INFO) }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()

    expect(redis.info).toHaveBeenCalledWith('memory')
    expect(health.isConnected()).toBe(true)
    expect(health.isAccepting()).toBe(true)
    expect(health.snapshot()).toEqual({
        connected: true,
        accepting: true,
        usedMemoryBytes: 17000000000,
        maxMemoryBytes: 48000000000,
        maxMemoryPolicy: 'allkeys-lru',
        utilizationPercent: 35.42,
    })

    health.stop()
})

test('rejects new work when Redis utilization reaches the configured threshold', async () => {
    const redis = { info: jest.fn().mockResolvedValue(HIGH_MEMORY_INFO) }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()

    expect(health.snapshot()).toMatchObject({
        connected: true,
        accepting: false,
        utilizationPercent: 90,
    })
    health.stop()
})

test.each([
    ['84.999% rounded to 85%', 84999, true],
    ['exactly 85%', 85000, false],
])('uses the raw ratio for admission at %s', async (_label, usedMemory, accepting) => {
    const redis = {
        info: jest.fn().mockResolvedValue(`used_memory:${usedMemory}
maxmemory:100000
maxmemory_policy:allkeys-lru
`),
    }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()

    expect(health.snapshot()).toMatchObject({
        utilizationPercent: 85,
        accepting,
    })
    health.stop()
})

test('treats maxmemory zero as unlimited while connected', async () => {
    const redis = {
        info: jest.fn().mockResolvedValue(`used_memory:17000000000
maxmemory:0
maxmemory_policy:noeviction
`),
    }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()

    expect(health.snapshot()).toMatchObject({
        connected: true,
        accepting: true,
        maxMemoryBytes: 0,
        utilizationPercent: null,
    })
    health.stop()
})

test('marks Redis disconnected on INFO failure without mutating Redis configuration', async () => {
    const redis = {
        info: jest.fn().mockRejectedValue(new Error('temporary Redis failure')),
        config: jest.fn(),
    }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()

    expect(health.isConnected()).toBe(false)
    expect(health.isAccepting()).toBe(false)
    expect(health.snapshot()).toMatchObject({ connected: false, accepting: false })
    expect(redis.config).not.toHaveBeenCalled()
    health.stop()
})

test('records Redis memory and connection failures through fail-safe hooks', async () => {
    jest.useFakeTimers()
    const redis = {
        info: jest.fn()
            .mockResolvedValueOnce(LOW_MEMORY_INFO)
            .mockRejectedValueOnce(new Error('redis://user:secret@redis.test')),
    }
    const metrics = {
        setRedisMemoryRatio: jest.fn(),
        redisConnectionError: jest.fn(() => { throw new Error('metrics failed') }),
    }
    const logger = { error: jest.fn(() => { throw new Error('logger failed') }) }
    const health = createRedisHealth({
        redis,
        rejectPercent: 85,
        pollIntervalMs: 5,
        metrics,
        logger,
    })

    await health.start()
    expect(metrics.setRedisMemoryRatio).toHaveBeenCalledWith(0.3542)
    await jest.advanceTimersByTimeAsync(5)
    health.stop()

    expect(metrics.redisConnectionError).toHaveBeenCalled()
    expect(health.isConnected()).toBe(false)
})

test('checks immediately, polls every five seconds, and stops idempotently', async () => {
    jest.useFakeTimers()
    const redis = { info: jest.fn().mockResolvedValue(LOW_MEMORY_INFO) }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()
    expect(redis.info).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(4999)
    expect(redis.info).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(redis.info).toHaveBeenCalledTimes(2)

    health.stop()
    health.stop()
    await jest.advanceTimersByTimeAsync(10000)

    expect(redis.info).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
})

test('does not overlap checks or resurrect state after stop', async () => {
    jest.useFakeTimers()
    const pendingInfo = deferred()
    const redis = {
        info: jest.fn()
            .mockResolvedValueOnce(LOW_MEMORY_INFO)
            .mockImplementationOnce(() => pendingInfo.promise),
    }
    const health = createRedisHealth({ redis, rejectPercent: 85 })

    await health.start()
    jest.advanceTimersByTime(5000)
    await Promise.resolve()
    expect(redis.info).toHaveBeenCalledTimes(2)

    jest.advanceTimersByTime(20000)
    expect(redis.info).toHaveBeenCalledTimes(2)

    health.stop()
    pendingInfo.resolve(HIGH_MEMORY_INFO)
    await pendingInfo.promise
    await Promise.resolve()
    await Promise.resolve()

    expect(health.snapshot()).toMatchObject({ connected: true, accepting: true })
    expect(jest.getTimerCount()).toBe(0)
})
