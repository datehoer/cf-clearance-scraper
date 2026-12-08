const { EventEmitter } = require('node:events')
const { createFairWorker } = require('../src/queue/fairWorker')

function deferred() {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
}
async function until(predicate) {
    const end = Date.now() + 3000
    while (!predicate()) {
        if (Date.now() > end) throw new Error('Worker barrier timed out')
        await new Promise(resolve => setTimeout(resolve, 5))
    }
}
function job(id) {
    return { id, extendLock: jest.fn().mockResolvedValue(1),
        moveToCompleted: jest.fn().mockResolvedValue(), moveToFailed: jest.fn().mockResolvedValue(),
        moveToWait: jest.fn().mockResolvedValue() }
}
function harness({ processor = jest.fn(), concurrency = 6, ...overrides } = {}) {
    const instances = []
    class Worker extends EventEmitter {
        constructor(name) {
            super(); this.name = name; this.jobs = []
            this.waitUntilReady = jest.fn().mockResolvedValue()
            this.startStalledCheckTimer = jest.fn().mockResolvedValue()
            this.getNextJob = jest.fn(async () => this.jobs.shift())
            this.close = jest.fn().mockResolvedValue()
            instances.push(this)
        }
    }
    const queueEvents = { token: new EventEmitter(), source: new EventEmitter() }
    const worker = createFairWorker({ Worker, names: { token: 'legacy', source: 'legacy-source' },
        connection: {}, prefix: 'test', processor, concurrency, queueEvents, pollIntervalMs: 20,
        ...overrides })
    const errors = []
    worker.on('error', error => errors.push(error))
    return { worker, instances, processor, errors, queueEvents }
}

test('returns a claim to Redis if pause wins while it is being fetched', async () => {
    const h = harness()
    const claim = deferred()
    const task = job('paused-claim')
    h.instances[0].getNextJob.mockReturnValueOnce(claim.promise)
    const run = h.worker.run()
    await until(() => h.instances[0].getNextJob.mock.calls.length > 0)
    await h.worker.pause(true)
    claim.resolve(task)
    await run
    expect(task.moveToWait).toHaveBeenCalledWith(expect.any(String))
    expect(h.processor).not.toHaveBeenCalled()
    expect(h.worker.snapshot()).toEqual({ token: 0, source: 0 })
    await h.worker.close()
})

test('draining waits for active jobs and resume starts another observed run', async () => {
    const gate = deferred()
    const h = harness({ processor: jest.fn(() => gate.promise), concurrency: 1 })
    h.instances[0].jobs.push(job('active'), job('waiting'))
    const run = h.worker.run()
    await until(() => h.processor.mock.calls.length === 1)
    let drained = false
    const pause = h.worker.pause(false).then(() => { drained = true })
    await run
    expect(drained).toBe(false)
    gate.resolve('result')
    await pause
    expect(h.processor).toHaveBeenCalledTimes(1)
    h.worker.resume()
    await until(() => h.processor.mock.calls.length === 2)
    await h.worker.close()
    expect(h.worker.snapshot()).toEqual({ token: 0, source: 0 })
    expect(h.queueEvents.token.listenerCount('waiting')).toBe(0)
})

test('renews a long job lock and completes without implicitly fetching another job', async () => {
    const gate = deferred()
    const task = job('long-job')
    const h = harness({ processor: () => gate.promise, lockDuration: 90 })
    h.instances[0].jobs.push(task)
    const run = h.worker.run()
    await until(() => task.extendLock.mock.calls.length >= 3)
    gate.resolve({ result: 'ok' })
    await until(() => task.moveToCompleted.mock.calls.length === 1)
    expect(task.extendLock).toHaveBeenCalledWith(expect.any(String), 90)
    expect(task.moveToCompleted).toHaveBeenCalledWith({ result: 'ok' }, expect.any(String), false)
    await h.worker.close(); await run
    expect(h.errors).toEqual([])
})

test('a lost lock aborts its job without publishing a result or disabling healthy work', async () => {
    const task = job('lost-lock')
    task.extendLock.mockResolvedValue(0)
    const h = harness({ lockDuration: 60, concurrency: 1,
        processor: jest.fn((task, { signal }) => task.id === 'next-job' ? Promise.resolve('healthy')
            : new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })) })
    h.instances[0].jobs.push(task, job('next-job'))
    const run = h.worker.run()
    await until(() => h.processor.mock.calls.length === 2)
    await h.worker.close(); await run
    expect(h.errors[0].message).toContain('lock was lost')
    expect(h.processor).toHaveBeenCalledTimes(2)
    expect(task.moveToCompleted).not.toHaveBeenCalled()
    expect(task.moveToFailed).not.toHaveBeenCalled()
    expect(h.worker.snapshot()).toEqual({ token: 0, source: 0 })
})

test('honors BullMQ deferred failure when a job has exhausted stalled recovery', async () => {
    const task = { ...job('stalled'), deferredFailure: 'job stalled more than allowable limit' }
    const h = harness()
    h.instances[1].jobs.push(task)
    const run = h.worker.run()
    await until(() => task.moveToFailed.mock.calls.length === 1)
    expect(h.processor).not.toHaveBeenCalled()
    expect(task.moveToFailed.mock.calls[0][0]).toMatchObject({ name: 'UnrecoverableError' })
    expect(task.moveToFailed.mock.calls[0][2]).toBe(false)
    await h.worker.close(); await run
})

test('concurrency one alternates backlogged classes and stays within one slot', async () => {
    const order = []
    const h = harness({ concurrency: 1, processor: async task => { order.push(task.id) } })
    for (let i = 0; i < 3; i++) {
        h.instances[0].jobs.push(job(`token-${i}`)); h.instances[1].jobs.push(job(`source-${i}`))
    }
    const run = h.worker.run()
    await until(() => order.length === 6)
    await h.worker.close(); await run
    expect(order).toEqual(['token-0', 'source-0', 'token-1', 'source-1', 'token-2', 'source-2'])
})


test('a transient claim failure is observed and polling resumes instead of wedging the worker', async () => {
    const h = harness()
    h.instances[0].getNextJob.mockRejectedValueOnce(new Error('Redis temporarily unavailable'))
    h.instances[0].jobs.push(job('after-reconnect'))
    const run = h.worker.run()
    await until(() => h.processor.mock.calls.length === 1)
    await h.worker.close(); await run
    expect(h.errors[0].message).toBe('Redis temporarily unavailable')
})

test('fast token failures cannot starve a backlogged source reservation', async () => {
    const order = []
    const h = harness({ processor: async task => {
        order.push(task.id)
        if (task.id.startsWith('token-')) throw new Error('Fast token failure')
        return 'source-result'
    } })
    for (let i = 0; i < 20; i++) h.instances[0].jobs.push(job(`token-${i}`))
    h.instances[1].jobs.push(job('source-reserved'))
    const run = h.worker.run()
    await until(() => order.length === 21)
    await h.worker.close(); await run
    expect(order.indexOf('source-reserved')).toBeLessThan(6)
})
