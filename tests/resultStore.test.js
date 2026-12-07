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
