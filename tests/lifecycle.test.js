const { EventEmitter } = require('node:events')

const {
    createRequestTracker,
    installLifecycle,
} = require('../src/module/lifecycle')

function createProcess() {
    const processObject = new EventEmitter()
    processObject.exitCode = undefined
    return processObject
}

async function waitUntil(predicate, attempts = 100) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (predicate()) return
        await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error('Condition was not met')
}

function createFixture(overrides = {}) {
    const calls = []
    const processObject = overrides.process || createProcess()
    const health = overrides.health || {
        startDraining: jest.fn(() => { calls.push('health.startDraining') }),
    }
    const runtime = overrides.runtime || {
        pause: jest.fn(async () => { calls.push('runtime.pause') }),
        close: jest.fn(async () => { calls.push('runtime.close') }),
    }
    const server = overrides.server || {
        close: jest.fn(callback => {
            calls.push('server.close')
            callback()
        }),
    }
    const requestTracker = overrides.requestTracker || {
        waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
    }
    const logger = overrides.logger || { error: jest.fn() }
    const forceExit = overrides.forceExit || jest.fn(code => {
        calls.push(`forceExit:${code}`)
    })
    const lifecycle = installLifecycle({
        process: processObject,
        health,
        runtime,
        server,
        requestTracker,
        logger,
        forceExit,
        graceMs: overrides.graceMs ?? 195000,
    })

    return {
        calls,
        processObject,
        health,
        runtime,
        server,
        requestTracker,
        logger,
        forceExit,
        lifecycle,
    }
}

test('request tracker waits for business requests and completion is idempotent', async () => {
    const tracker = createRequestTracker()
    const finishFirst = tracker.begin()
    const finishSecond = tracker.begin()
    let settled = false
    const waiting = tracker.waitForInflight().then(() => { settled = true })

    expect(tracker.inflight()).toBe(2)
    finishFirst()
    finishFirst()
    await Promise.resolve()
    expect(tracker.inflight()).toBe(1)
    expect(settled).toBe(false)

    finishSecond()
    await waiting
    expect(tracker.inflight()).toBe(0)
    expect(settled).toBe(true)
    await expect(tracker.waitForInflight()).resolves.toBeUndefined()
})

test('shutdown follows the exact order and repeated calls return one promise', async () => {
    const fixture = createFixture()

    const first = fixture.lifecycle.shutdown('SIGTERM')
    const second = fixture.lifecycle.shutdown('SIGINT')

    expect(second).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect(fixture.calls).toEqual([
        'health.startDraining',
        'server.close',
        'waitForInflight',
        'runtime.pause',
        'runtime.close',
    ])
    expect(fixture.processObject.exitCode).toBeUndefined()
    expect(fixture.forceExit).not.toHaveBeenCalled()
})

test('starts server close but keeps Worker fetching until accepted requests drain', async () => {
    const calls = []
    const requestTracker = createRequestTracker()
    const completeRequest = requestTracker.begin()
    const runtime = {
        pause: jest.fn(async () => { calls.push('runtime.pause') }),
        close: jest.fn(async () => { calls.push('runtime.close') }),
    }
    const server = {
        close: jest.fn(callback => {
            calls.push('server.close')
            callback()
        }),
    }
    const lifecycle = installLifecycle({
        process: createProcess(),
        health: {
            startDraining: jest.fn(() => { calls.push('health.startDraining') }),
        },
        runtime,
        server,
        requestTracker,
    })

    const shutdown = lifecycle.shutdown('SIGTERM')
    try {
        await waitUntil(() => server.close.mock.calls.length === 1)

        expect(calls).toEqual(['health.startDraining', 'server.close'])
        expect(requestTracker.inflight()).toBe(1)
        expect(runtime.pause).not.toHaveBeenCalled()
    } finally {
        completeRequest()
        await shutdown.catch(() => {})
    }
    await expect(shutdown).resolves.toBeUndefined()

    expect(calls).toEqual([
        'health.startDraining',
        'server.close',
        'runtime.pause',
        'runtime.close',
    ])
})

test('resolves the server lazily and exposes shutdown state', async () => {
    const calls = []
    let currentServer
    const getServer = jest.fn(() => {
        calls.push('getServer')
        return currentServer
    })
    const lifecycle = installLifecycle({
        process: createProcess(),
        health: {
            startDraining: jest.fn(() => { calls.push('health.startDraining') }),
        },
        runtime: {
            pause: jest.fn(async () => { calls.push('runtime.pause') }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        getServer,
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
    })

    expect(lifecycle.isShuttingDown()).toBe(false)
    currentServer = {
        close: jest.fn(callback => {
            calls.push('server.close')
            callback()
        }),
    }
    expect(getServer).not.toHaveBeenCalled()

    const shutdown = lifecycle.shutdown('test')
    expect(lifecycle.isShuttingDown()).toBe(true)
    await expect(shutdown).resolves.toBeUndefined()
    expect(getServer).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
        'health.startDraining',
        'getServer',
        'server.close',
        'waitForInflight',
        'runtime.pause',
        'runtime.close',
    ])
})

test('awaits an async server resolver and closes the late server in shutdown order', async () => {
    const calls = []
    let publishServer
    const serverRendezvous = new Promise(resolve => {
        publishServer = resolve
    })
    const getServer = jest.fn(() => {
        calls.push('getServer')
        return serverRendezvous
    })
    const server = {
        close: jest.fn(callback => {
            calls.push('server.close')
            callback()
        }),
    }
    const lifecycle = installLifecycle({
        process: createProcess(),
        health: {
            startDraining: jest.fn(() => { calls.push('health.startDraining') }),
        },
        runtime: {
            pause: jest.fn(async () => { calls.push('runtime.pause') }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        getServer,
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
    })
    let settled = false

    const shutdown = lifecycle.shutdown('test').then(() => {
        settled = true
    })
    await waitUntil(() => getServer.mock.calls.length === 1)

    expect(settled).toBe(false)
    expect(server.close).not.toHaveBeenCalled()
    publishServer(server)
    await shutdown

    expect(getServer).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
        'health.startDraining',
        'getServer',
        'waitForInflight',
        'runtime.pause',
        'server.close',
        'runtime.close',
    ])
})

test.each(['resolver', 'server.close'])(
    'a non-settling async %s remains grace-bounded and force-exits once',
    async pendingStep => {
        jest.useFakeTimers()
        const calls = []
        const processObject = createProcess()
        const server = {
            close: jest.fn(() => {
                calls.push('server.close')
            }),
        }
        const getServer = jest.fn(() => {
            calls.push('getServer')
            if (pendingStep === 'resolver') return new Promise(() => {})
            return Promise.resolve(server)
        })
        const forceExit = jest.fn(code => { calls.push(`forceExit:${code}`) })
        const lifecycle = installLifecycle({
            process: processObject,
            health: {
                startDraining: jest.fn(() => { calls.push('health.startDraining') }),
            },
            runtime: {
                pause: jest.fn(async () => { calls.push('runtime.pause') }),
                close: jest.fn(async () => { calls.push('runtime.close') }),
            },
            getServer,
            requestTracker: {
                waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
            },
            forceExit,
            graceMs: 50,
        })

        try {
            processObject.emit('SIGTERM')
            const outcome = lifecycle.shutdown('observer').catch(error => error)
            await jest.advanceTimersByTimeAsync(50)

            await expect(outcome).resolves.toMatchObject({ code: 'SHUTDOWN_TIMEOUT' })
            expect(getServer).toHaveBeenCalledTimes(1)
            expect(calls).toEqual(pendingStep === 'resolver'
                ? [
                    'health.startDraining',
                    'getServer',
                    'waitForInflight',
                    'runtime.pause',
                    'runtime.close',
                    'forceExit:1',
                ]
                : [
                    'health.startDraining',
                    'getServer',
                    'server.close',
                    'waitForInflight',
                    'runtime.pause',
                    'runtime.close',
                    'forceExit:1',
                ])
            expect(forceExit).toHaveBeenCalledTimes(1)

            processObject.emit('SIGINT')
            await Promise.resolve()
            expect(forceExit).toHaveBeenCalledTimes(1)
        } finally {
            jest.useRealTimers()
        }
    },
)

test('SIGTERM and SIGINT share the idempotent shutdown path and dispose removes handlers', async () => {
    const fixture = createFixture()

    fixture.processObject.emit('SIGTERM')
    fixture.processObject.emit('SIGINT')
    await fixture.lifecycle.shutdown('test')

    expect(fixture.calls).toEqual([
        'health.startDraining',
        'server.close',
        'waitForInflight',
        'runtime.pause',
        'runtime.close',
    ])
    expect(fixture.processObject.listenerCount('SIGTERM')).toBe(1)
    expect(fixture.processObject.listenerCount('SIGINT')).toBe(1)
    expect(fixture.forceExit).not.toHaveBeenCalled()

    fixture.lifecycle.dispose()
    fixture.lifecycle.dispose()
    expect(fixture.processObject.listenerCount('SIGTERM')).toBe(0)
    expect(fixture.processObject.listenerCount('SIGINT')).toBe(0)
})

test('shutdown continues after every intermediate failure and surfaces the first safely', async () => {
    const calls = []
    const firstError = new Error('redis.internal first-secret')
    const fixture = createFixture({
        health: {
            startDraining: jest.fn(() => {
                calls.push('health.startDraining')
                throw firstError
            }),
        },
        runtime: {
            pause: jest.fn(async () => {
                calls.push('runtime.pause')
                throw new Error('pause-secret')
            }),
            close: jest.fn(async () => {
                calls.push('runtime.close')
                throw new Error('close-secret')
            }),
        },
        server: {
            close: jest.fn(() => {
                calls.push('server.close')
                throw new Error('server-secret')
            }),
        },
        requestTracker: {
            waitForInflight: jest.fn(async () => {
                calls.push('waitForInflight')
                throw new Error('tracker-secret')
            }),
        },
    })

    await expect(fixture.lifecycle.shutdown('SIGTERM')).rejects.toBe(firstError)
    expect(calls).toEqual([
        'health.startDraining',
        'server.close',
        'waitForInflight',
        'runtime.pause',
        'runtime.close',
    ])
    expect(fixture.processObject.exitCode).toBe(1)
    expect(fixture.logger.error).toHaveBeenCalledTimes(1)
    expect(fixture.forceExit).not.toHaveBeenCalled()
    const logged = JSON.stringify(fixture.logger.error.mock.calls)
    expect(logged).toContain('shutdown_failed')
    expect(logged).not.toMatch(/redis\.internal|secret/u)
})

test('a signal timeout initiates every cleanup step before force-exiting exactly once', async () => {
    jest.useFakeTimers()
    const calls = []
    const fixture = createFixture({
        graceMs: 50,
        health: {
            startDraining: jest.fn(() => { calls.push('health.startDraining') }),
        },
        runtime: {
            pause: jest.fn(() => {
                calls.push('runtime.pause')
                return new Promise(() => {})
            }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        server: {
            close: jest.fn(callback => {
                calls.push('server.close')
                callback()
            }),
        },
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
        forceExit: jest.fn(code => { calls.push(`forceExit:${code}`) }),
    })

    try {
        fixture.processObject.emit('SIGTERM')
        fixture.processObject.emit('SIGINT')
        const outcome = fixture.lifecycle.shutdown('observer').catch(error => error)
        await jest.advanceTimersByTimeAsync(50)

        await expect(outcome).resolves.toMatchObject({ code: 'SHUTDOWN_TIMEOUT' })
        expect(calls).toEqual([
            'health.startDraining',
            'server.close',
            'waitForInflight',
            'runtime.pause',
            'runtime.close',
            'forceExit:1',
        ])
        expect(fixture.forceExit).toHaveBeenCalledTimes(1)

        fixture.processObject.emit('SIGTERM')
        await Promise.resolve()
        expect(fixture.forceExit).toHaveBeenCalledTimes(1)
    } finally {
        jest.useRealTimers()
    }
})

test('a signal cleanup failure uses process.exit after continuing cleanup', async () => {
    const calls = []
    const firstError = new Error('drain failed')
    const processObject = createProcess()
    processObject.exit = jest.fn(code => { calls.push(`process.exit:${code}`) })
    const lifecycle = installLifecycle({
        process: processObject,
        health: {
            startDraining: jest.fn(() => {
                calls.push('health.startDraining')
                throw firstError
            }),
        },
        runtime: {
            pause: jest.fn(async () => { calls.push('runtime.pause') }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        server: {
            close: jest.fn(callback => {
                calls.push('server.close')
                callback()
            }),
        },
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
        logger: { error: jest.fn() },
        graceMs: 195000,
    })

    processObject.emit('SIGTERM')
    await expect(lifecycle.shutdown('observer')).rejects.toBe(firstError)
    await Promise.resolve()

    expect(calls).toEqual([
        'health.startDraining',
        'server.close',
        'waitForInflight',
        'runtime.pause',
        'runtime.close',
        'process.exit:1',
    ])
    expect(processObject.exit).toHaveBeenCalledTimes(1)
    expect(processObject.exit).toHaveBeenCalledWith(1)
})

test('the total grace bounds shutdown, still initiates remaining cleanup, and observes late rejection', async () => {
    jest.useFakeTimers()
    let rejectPause
    const calls = []
    const fixture = createFixture({
        graceMs: 50,
        health: {
            startDraining: jest.fn(() => { calls.push('health.startDraining') }),
        },
        runtime: {
            pause: jest.fn(() => {
                calls.push('runtime.pause')
                return new Promise((_resolve, reject) => { rejectPause = reject })
            }),
            close: jest.fn(async () => { calls.push('runtime.close') }),
        },
        server: {
            close: jest.fn(callback => {
                calls.push('server.close')
                callback()
            }),
        },
        requestTracker: {
            waitForInflight: jest.fn(async () => { calls.push('waitForInflight') }),
        },
    })

    try {
        const shutdown = fixture.lifecycle.shutdown('SIGTERM')
        await jest.advanceTimersByTimeAsync(50)

        await expect(shutdown).rejects.toMatchObject({ code: 'SHUTDOWN_TIMEOUT' })
        expect(calls).toEqual([
            'health.startDraining',
            'server.close',
            'waitForInflight',
            'runtime.pause',
            'runtime.close',
        ])

        rejectPause(new Error('late pause rejection'))
        await Promise.resolve()
    } finally {
        jest.useRealTimers()
    }
})
