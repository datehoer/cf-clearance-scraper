const {
    createRecycleGate,
    loadStressConfig,
    profileForRequest,
    startFixtureServer,
} = require('../scripts/browserMemoryStress')

test('loads bounded browser-memory stress defaults', () => {
    expect(loadStressConfig({})).toEqual({
        profile: 'success',
        requests: 1000,
        concurrency: 1,
        successTimeoutMs: 5000,
        timeoutRequestMs: 1000,
        cleanupTimeoutMs: 2000,
        abortDelayMs: 10,
        slowDelayMs: 3000,
        sampleEvery: 250,
        recycleMaxJobs: 10,
        recycleHeapUsedBytes: 268435456,
        maxHeapGrowthBytes: 100663296,
    })
})

test('rejects unsupported or unbounded stress inputs', () => {
    expect(() => loadStressConfig({ STRESS_PROFILE: 'external' }))
        .toThrow('STRESS_PROFILE is unsupported')
    expect(() => loadStressConfig({ STRESS_REQUESTS: '0' }))
        .toThrow('STRESS_REQUESTS must be a positive integer')
    expect(() => loadStressConfig({ STRESS_CONCURRENCY: '1.5' }))
        .toThrow('STRESS_CONCURRENCY must be a positive integer')
})

test('cycles mixed profiles deterministically', () => {
    expect(Array.from({ length: 7 }, (_value, index) => profileForRequest('mixed', index + 1)))
        .toEqual(['success', 'timeout', 'abort', 'success', 'timeout', 'abort', 'success'])
})

test('fixture server binds only to loopback and serves success and bounded slow paths', async () => {
    const fixture = await startFixtureServer({ slowDelayMs: 5 })
    try {
        expect(fixture.origin).toMatch(/^http:\/\/127\.0\.0\.1:/u)
        await expect(fetch(`${fixture.origin}/ok`).then(response => response.text()))
            .resolves.toContain('memory-stress')
        await expect(fetch(`${fixture.origin}/slow`).then(response => response.text()))
            .resolves.toContain('slow')
    } finally {
        await fixture.close()
    }
})

test('recycle gate drains active work before a single recycle', async () => {
    let listener
    let finishRecycle
    const recycle = jest.fn(() => new Promise(resolve => {
        finishRecycle = resolve
    }))
    const browserManager = {
        onRecycleRequest: jest.fn(nextListener => {
            listener = nextListener
            return jest.fn()
        }),
        recycle,
        recordJobSettled: jest.fn(),
    }
    const gate = createRecycleGate(browserManager)
    await gate.acquire()
    await gate.acquire()

    listener('max_jobs')
    gate.release()
    expect(recycle).not.toHaveBeenCalled()
    gate.release()
    expect(recycle).toHaveBeenCalledWith('max_jobs')

    finishRecycle()
    await gate.settle()
    expect(recycle).toHaveBeenCalledTimes(1)
    expect(browserManager.recordJobSettled).toHaveBeenCalledTimes(2)
    gate.close()
})
