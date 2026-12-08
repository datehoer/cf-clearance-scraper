const { createResultStore } = require('../src/queue/resultStore')

test('stores with TTL and consumes once', async () => {
    const redis = {
        set: jest.fn(),
        getdel: jest.fn()
            .mockResolvedValueOnce('{"v":1}')
            .mockResolvedValueOnce(null),
        del: jest.fn(),
    }
    const codec = {
        encodeResult: jest.fn().mockResolvedValue({ v: 1 }),
        decodeResult: jest.fn().mockResolvedValue({ code: 200 }),
    }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })

    await expect(store.put('job-1', { code: 200 }))
        .resolves.toEqual({ resultKey: 'cfcs:result:job-1' })
    expect(codec.encodeResult).toHaveBeenCalledWith({ code: 200 })
    expect(redis.set).toHaveBeenCalledWith('cfcs:result:job-1', '{"v":1}', 'EX', 60)

    await expect(store.take('job-1')).resolves.toEqual({ code: 200 })
    expect(redis.getdel).toHaveBeenNthCalledWith(1, 'cfcs:result:job-1')
    expect(codec.decodeResult).toHaveBeenCalledWith({ v: 1 })

    await expect(store.take('job-1')).resolves.toBeNull()
    expect(redis.getdel).toHaveBeenNthCalledWith(2, 'cfcs:result:job-1')
    expect(codec.decodeResult).toHaveBeenCalledTimes(1)
})

test('classifies Redis result-write failures without exposing connection details', async () => {
    const redisFailure = new Error(
        'SET redis://user:secret@redis.internal:6379/5 failed',
    )
    const redis = { set: jest.fn().mockRejectedValue(redisFailure) }
    const codec = {
        encodeResult: jest.fn().mockResolvedValue({ version: 1, data: 'encrypted' }),
    }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })

    const error = await store.put('job-redis-failure', { code: 200 })
        .catch(caught => caught)

    expect(error).toMatchObject({
        message: 'REDIS_UNAVAILABLE',
        code: 'REDIS_UNAVAILABLE',
        statusCode: 503,
        retryable: true,
    })
    expect(error).not.toBe(redisFailure)
    expect(error.cause).toBeUndefined()
    expect(JSON.stringify(error)).not.toContain('secret')
})

test('preserves codec failures before the Redis result write', async () => {
    const codecFailure = Object.assign(new Error('Result exceeds configured limit'), {
        code: 'RESULT_TOO_LARGE',
        retryable: false,
    })
    const redis = { set: jest.fn() }
    const codec = { encodeResult: jest.fn().mockRejectedValue(codecFailure) }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })

    await expect(store.put('job-codec-failure', { source: '<html>' }))
        .rejects.toBe(codecFailure)
    expect(redis.set).not.toHaveBeenCalled()
})

test('preserves envelope serialization failures before the Redis result write', async () => {
    const redis = { set: jest.fn() }
    const codec = { encodeResult: jest.fn().mockResolvedValue({ data: 1n }) }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })

    const error = await store.put('job-serialization-failure', { code: 200 })
        .catch(caught => caught)

    expect(error).toBeInstanceOf(TypeError)
    expect(error.message).toContain('BigInt')
    expect(Object.hasOwn(error, 'code')).toBe(false)
    expect(redis.set).not.toHaveBeenCalled()
})

test('removes the result key idempotently', async () => {
    const redis = {
        set: jest.fn(),
        getdel: jest.fn(),
        del: jest.fn()
            .mockResolvedValueOnce(1)
            .mockResolvedValueOnce(0),
    }
    const codec = {
        encodeResult: jest.fn(),
        decodeResult: jest.fn(),
    }
    const store = createResultStore({ redis, codec, prefix: 'cfcs', ttlSeconds: 60 })

    await expect(store.remove('job-2')).resolves.toBeUndefined()
    await expect(store.remove('job-2')).resolves.toBeUndefined()
    expect(redis.del).toHaveBeenNthCalledWith(1, 'cfcs:result:job-2')
    expect(redis.del).toHaveBeenNthCalledWith(2, 'cfcs:result:job-2')
})

test('observes uncompressed result bytes without changing stored metadata', async () => {
    const redis = { set: jest.fn() }
    const codec = {
        encodeResult: jest.fn().mockResolvedValue({
            version: 1,
            originalBytes: 321,
            data: 'encrypted-result',
        }),
    }
    const metrics = { observeResultBytes: jest.fn() }
    const store = createResultStore({
        redis,
        codec,
        prefix: 'cfcs',
        ttlSeconds: 60,
        metrics,
    })

    await expect(store.put('job-3', { source: '<secret>' }))
        .resolves.toEqual({ resultKey: 'cfcs:result:job-3' })
    expect(metrics.observeResultBytes).toHaveBeenCalledWith(321)
})
