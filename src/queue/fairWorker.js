const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { UnrecoverableError } = require('bullmq')

// Manual fetching is a public BullMQ API. One dispatcher owns admission to both
// queues, so a job never holds a worker slot while waiting for another semaphore.
function createFairWorker({
    Worker, names, connection, prefix, processor, queueEvents,
    concurrency, sourceReservedSlots = concurrency === 1 ? 0 : 1,
    pollIntervalMs = 1000, lockDuration = 30000, stalledInterval = 30000,
}) {
    const worker = new EventEmitter()
    const groups = ['token', 'source']
    const active = { token: 0, source: 0 }
    const inFlight = new Set()
    const workers = Object.fromEntries(groups.map(group => [group, new Worker(names[group], null, {
        connection, prefix, autorun: false, lockDuration, stalledInterval,
    })]))
    let paused = false
    let closing = false
    let runPromise = null
    let closePromise = null
    let lastGroup = 'source'
    let pendingWake = false
    let resolveWake = null

    function wake() {
        pendingWake = true
        resolveWake?.()
    }
    async function waitForWork() {
        if (pendingWake) { pendingWake = false; return }
        let timer
        await new Promise(resolve => {
            resolveWake = resolve
            timer = setTimeout(resolve, pollIntervalMs)
        })
        clearTimeout(timer)
        resolveWake = null
        pendingWake = false
    }
    for (const group of groups) {
        workers[group].on('error', error => worker.emit('error', error))
        workers[group].on('stalled', id => worker.emit('stalled', id))
        queueEvents[group].on('waiting', wake)
    }

    function preferredGroup() {
        if (concurrency === 1) return lastGroup === 'token' ? 'source' : 'token'
        const sourceBelow = active.source < sourceReservedSlots
        const tokenBelow = active.token < concurrency - sourceReservedSlots
        // A fast-settling class may never fill its reservation. Alternate while
        // both are below quota so a continuous fast backlog cannot starve either.
        if (sourceBelow && tokenBelow) return lastGroup === 'token' ? 'source' : 'token'
        return sourceBelow ? 'source' : 'token'
    }

    async function execute(job, token, group) {
        const controller = new AbortController()
        let leaseLost = false
        let renewal = null
        const timer = setInterval(() => {
            if (renewal !== null) return
            renewal = job.extendLock(token, lockDuration).then(extended => {
                if (!extended) throw new Error('Browser job lock was lost')
            }).catch(error => {
                leaseLost = true
                controller.abort(error)
                worker.emit('error', error)
            }).finally(() => { renewal = null })
        }, Math.floor(lockDuration / 3))
        try {
            let result, failure
            try {
                if (job.deferredFailure) throw new UnrecoverableError(job.deferredFailure)
                result = await processor(job, { signal: controller.signal })
            } catch (error) {
                failure = error
            }
            // Do not race a renewal against the terminal transition or fetch a
            // next job implicitly: every claim must pass through the dispatcher.
            clearInterval(timer)
            if (renewal !== null) await renewal
            if (leaseLost) return
            if (failure) {
                await job.moveToFailed(failure, token, false)
                worker.emit('failed', job, failure)
            } else {
                await job.moveToCompleted(result, token, false)
                worker.emit('completed', job, result)
            }
        } catch (error) {
            worker.emit('error', error)
        } finally {
            clearInterval(timer)
            active[group]--
            wake()
        }
    }

    async function dispatch() {
        await Promise.all(groups.map(async group => {
            await workers[group].waitUntilReady()
            await workers[group].startStalledCheckTimer()
        }))
        while (!paused && !closing) {
            try {
                if (active.token + active.source < concurrency) {
                    const first = preferredGroup()
                    let claimed = false
                    for (const group of [first, first === 'token' ? 'source' : 'token']) {
                        if (paused || closing) break
                        const token = randomUUID()
                        // block:false also promotes due delayed retries. Checking only
                        // the wait list would strand a queue containing delayed jobs.
                        const job = await workers[group].getNextJob(token, { block: false })
                        if (!job) continue
                        if (paused || closing) {
                            await job.moveToWait(token)
                            break
                        }
                        active[group]++
                        lastGroup = group
                        const operation = execute(job, token, group)
                        inFlight.add(operation)
                        void operation.finally(() => inFlight.delete(operation))
                        claimed = true
                        break
                    }
                    if (claimed) continue
                }
            } catch (error) {
                // Like a normal BullMQ worker, retry polling after Redis recovers.
                // A transient claim/settlement error must not disable this Pod.
                worker.emit('error', error)
            }
            await waitForWork()
        }
    }

    Object.assign(worker, {
        waitUntilReady: () => Promise.all(groups.map(group => workers[group].waitUntilReady())),
        run() {
            if (runPromise !== null) return Promise.reject(new Error('Worker is already running.'))
            if (paused || closing) return Promise.resolve()
            runPromise = dispatch().finally(() => { runPromise = null })
            return runPromise
        },
        async pause(doNotWaitActive) {
            paused = true
            wake()
            if (!doNotWaitActive) {
                await runPromise
                await Promise.all(inFlight)
            }
        },
        resume() {
            if (closing) return
            paused = false
            if (runPromise === null) worker.run()
            else wake()
        },
        close() {
            if (closePromise !== null) return closePromise
            closing = true
            paused = true
            wake()
            closePromise = (async () => {
                await runPromise?.catch(() => {})
                await Promise.all(inFlight)
                for (const group of groups) queueEvents[group].removeListener('waiting', wake)
                const outcomes = await Promise.allSettled(groups.map(group => workers[group].close()))
                const failure = outcomes.find(outcome => outcome.status === 'rejected')
                if (failure) throw failure.reason
            })()
            return closePromise
        },
        snapshot: () => ({ ...active }),
    })
    return worker
}

module.exports = { createFairWorker }
