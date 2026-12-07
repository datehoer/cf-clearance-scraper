// Bounded in-process admission runner.
//
// Ported from Jobright's src/module/vmJobRunner.js: the cfsolve native engine
// needs exactly the same admission semantics (a hard slot limit, a bounded
// waiting line, one shared caller deadline) without going through BullMQ.
// Error codes are kept identical because cfsolveProducer translates
// QUEUE_FULL/REQUEST_TIMEOUT into CFSOLVE_CAPACITY/CFSOLVE_TIMEOUT.

function serviceError(message, { code, statusCode, retryable }) {
    const error = new Error(message)
    error.code = code
    error.statusCode = statusCode
    error.retryable = retryable
    return error
}

function queueFullError() {
    return serviceError('The request queue is full', {
        code: 'QUEUE_FULL', statusCode: 429, retryable: true,
    })
}

function timeoutError() {
    return serviceError('The request deadline was exceeded', {
        code: 'REQUEST_TIMEOUT', statusCode: 504, retryable: true,
    })
}

function abortedError() {
    return serviceError('The request was aborted by the client', {
        code: 'REQUEST_ABORTED', statusCode: 499, retryable: false,
    })
}

function positiveInteger(value, fallback) {
    return Number.isInteger(value) && value > 0 ? value : fallback
}

function createBoundedJobRunner({ execute, concurrency, maxWaiting, requestTimeoutMs }) {
    if (typeof execute !== 'function') {
        throw new TypeError('BoundedJobRunner requires an execute function')
    }
    const limit = positiveInteger(concurrency, 1)
    const waitingLimit = positiveInteger(maxWaiting, limit)
    const deadlineMs = positiveInteger(requestTimeoutMs, 60000)
    const waiting = []
    let active = 0

    function drain() {
        while (active < limit && waiting.length > 0) {
            const task = waiting.shift()
            if (!task.cancelled) task.start()
        }
    }

    function submit(data, { signal, requestTimeoutMs: callerTimeoutMs } = {}) {
        if (signal?.aborted) return Promise.reject(abortedError())
        if (active >= limit && waiting.length >= waitingLimit) {
            return Promise.reject(queueFullError())
        }

        return new Promise((resolve, reject) => {
            const timeoutMs = Number.isSafeInteger(callerTimeoutMs) && callerTimeoutMs > 0
                ? Math.min(deadlineMs, callerTimeoutMs) : deadlineMs
            const expiresAt = Date.now() + timeoutMs
            const controller = new AbortController()
            let started = false
            let cancellationError = null
            let clientSettled = false
            let slotReleased = false
            const task = { cancelled: false, start: null }

            function cleanup() {
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
            }

            function settleClient(error, result) {
                if (clientSettled) return
                clientSettled = true
                cleanup()
                if (error) reject(error)
                else resolve(result)
            }

            function releaseSlot() {
                if (slotReleased) return
                slotReleased = true
                if (started) {
                    active -= 1
                } else {
                    const waitingIndex = waiting.indexOf(task)
                    if (waitingIndex >= 0) waiting.splice(waitingIndex, 1)
                }
                drain()
            }

            function complete(error, result) {
                settleClient(cancellationError || error, result)
                releaseSlot()
            }

            function cancel(error) {
                if (clientSettled || cancellationError !== null) return
                cancellationError = error
                task.cancelled = true
                controller.abort(error)
                settleClient(error)
                if (!started) releaseSlot()
            }

            function onAbort() {
                cancel(abortedError())
            }

            const timer = setTimeout(() => {
                cancel(timeoutError())
            }, timeoutMs)
            signal?.addEventListener('abort', onAbort, { once: true })

            task.start = () => {
                if (task.cancelled) return
                started = true
                active += 1
                Promise.resolve()
                    .then(() => execute(data, {
                        signal: controller.signal,
                        timeoutMs: Math.max(1, expiresAt - Date.now()),
                    }))
                    .then(
                        result => complete(null, result),
                        error => complete(error),
                    )
            }

            if (active < limit) task.start()
            else waiting.push(task)
        })
    }

    return { submit }
}

module.exports = { createBoundedJobRunner }
