const crypto = require('node:crypto')

const JOB_NAME = 'browser-job'
const WAITING_LIKE_STATES = new Set(['waiting', 'prioritized', 'delayed'])
const WAIT_FAILURE_CODES = Object.freeze({
    BROWSER_TIMEOUT: 'BROWSER_TIMEOUT',
    SOURCE_CHALLENGE_TIMEOUT: 'SOURCE_CHALLENGE_TIMEOUT',
    SOURCE_NAVIGATION_FAILED: 'SOURCE_NAVIGATION_FAILED',
    'Browser is not ready': 'BROWSER_NOT_READY',
    REDIS_UNAVAILABLE: 'REDIS_UNAVAILABLE',
    'Request deadline exceeded': 'REQUEST_TIMEOUT',
    'Insufficient time remaining for a retry': 'RETRY_BUDGET_EXHAUSTED',
})
const PUBLIC_ERRORS = Object.freeze({
    BROWSER_NOT_READY: ['The browser is temporarily unavailable', 503, true],
    BROWSER_TIMEOUT: ['The browser operation timed out', 504, true],
    SOURCE_CHALLENGE_TIMEOUT: ['The target challenge did not clear before the deadline', 504, false],
    SOURCE_NAVIGATION_FAILED: ['The target page navigation failed', 504, false],
    QUEUE_FULL: ['The request queue is full', 429, true],
    QUEUE_TIMEOUT: ['The request waited too long to start', 429, true],
    REDIS_UNAVAILABLE: ['The distributed queue is temporarily unavailable', 503, true],
    REQUEST_TIMEOUT: ['The request deadline was exceeded', 504, true],
    REQUEST_ABORTED: ['The request was aborted by the client', 499, false],
    RETRY_BUDGET_EXHAUSTED: ['Insufficient time remaining for a retry', 504, false],
    RESULT_UNAVAILABLE: ['The completed result is no longer available', 503, true],
})

function publicError(code) {
    const [message, statusCode, retryable] = PUBLIC_ERRORS[code]
    const error = new Error(message)
    error.code = code
    error.statusCode = statusCode
    error.retryable = retryable
    return error
}

function internalFailure() {
    const error = new Error('The request could not be completed')
    error.statusCode = 500
    error.retryable = false
    return error
}

function waitFailure(error) {
    if (error instanceof Error && Object.hasOwn(WAIT_FAILURE_CODES, error.message)) {
        return publicError(WAIT_FAILURE_CODES[error.message])
    }
    return internalFailure()
}

function observeOperation(operation) {
    let promise
    try {
        promise = Promise.resolve(operation())
    } catch (error) {
        promise = Promise.reject(error)
    }

    return promise.then(
        value => ({ status: 'fulfilled', value }),
        error => ({ status: 'rejected', error }),
    )
}

function withoutRequestCredentials(data) {
    const { clientKey: _clientKey, authToken: _authToken, ...browserTaskData } = data
    return browserTaskData
}

function createJobProducer({
    queue,
    queueEvents,
    getWaitingCount = () => queue.getWaitingCount(),
    redis,
    redisHealth,
    codec,
    resultStore,
    prefix,
    maxWaiting,
    queueWaitTimeoutMs,
    requestDeadlineMs,
    sourceRequestDeadlineMs = 80000,
    sourceQueueWaitTimeoutMs = 10000,
    attempts,
    backoffMs,
    clock = { now: Date.now },
    uuid = crypto.randomUUID,
    logger,
}) {
    const cancellationTtlSeconds = Math.max(1, Math.ceil(requestDeadlineMs / 1000))

    function safeLog(level, createEntry) {
        try {
            logger?.[level]?.(createEntry())
        } catch (_error) {
            // Logging must never affect queue admission or request deadlines.
        }
    }

    async function submit(data, { signal, requestId = uuid(), requestTimeoutMs } = {}) {
        if (signal?.aborted) throw publicError('REQUEST_ABORTED')
        if (requestTimeoutMs !== undefined
            && (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0)) {
            throw new TypeError('requestTimeoutMs must be a positive safe integer')
        }

        let accepting
        try {
            accepting = redisHealth.isAccepting()
        } catch (_error) {
            throw publicError('REDIS_UNAVAILABLE')
        }
        if (!accepting) throw publicError('REDIS_UNAVAILABLE')

        const createdAt = clock.now()
        const configuredDeadlineMs = data?.mode === 'source'
            ? Math.min(requestDeadlineMs, sourceRequestDeadlineMs) : requestDeadlineMs
        // Persist one shortened deadline for admission, every retry, and Workers.
        const deadlineAt = createdAt + Math.min(configuredDeadlineMs, requestTimeoutMs ?? configuredDeadlineMs)
        let abortHandler = null
        let deadlineTimer = null
        let queueTimer = null
        let terminal = null
        let closed = false
        let job = null
        let cleanupStarted = false
        let stateInspection = null
        let waitSettled = false
        let resolveTerminal
        const terminalPromise = new Promise(resolve => {
            resolveTerminal = resolve
        })

        function inspectState(targetJob) {
            if (stateInspection !== null) return stateInspection

            const inspection = observeOperation(() => targetJob.getState())
            stateInspection = inspection
            void inspection.then(() => {
                if (stateInspection === inspection) stateInspection = null
            })
            return inspection
        }

        function inspectQueueWait(targetJob) {
            return observeOperation(async () => {
                const state = await targetJob.getState()
                if (!WAITING_LIKE_STATES.has(state)) {
                    return { state, attemptsStarted: 0, missing: false }
                }

                const currentJob = await queue.getJob(targetJob.id)
                if (currentJob === null || currentJob === undefined) {
                    return { state: null, attemptsStarted: 0, missing: true }
                }

                const currentState = await currentJob.getState()
                const attemptsStarted = Number(currentJob.attemptsStarted) || 0
                if (!WAITING_LIKE_STATES.has(currentState) || attemptsStarted > 0) {
                    return { state: currentState, attemptsStarted, missing: false }
                }

                const latestJob = await queue.getJob(targetJob.id)
                if (latestJob === null || latestJob === undefined) {
                    return { state: null, attemptsStarted: 0, missing: true }
                }

                return {
                    state: currentState,
                    attemptsStarted: Number(latestJob.attemptsStarted) || 0,
                    missing: false,
                }
            })
        }

        function startCancellationMarker(targetJob) {
            // Cleanup is best effort. Converting rejection to an outcome keeps a late
            // Redis/BullMQ failure from becoming an unhandled rejection.
            void observeOperation(() => redis.set(
                `${prefix}:cancel:${targetJob.id}`,
                '1',
                'EX',
                cancellationTtlSeconds,
            ))
        }

        function removeWaitingJob(targetJob) {
            const removal = observeOperation(() => targetJob.remove())
            void removal.then(outcome => {
                // The waiting state was only a snapshot. A failed remove can mean a
                // Worker acquired the lock, so leave the TTL-bound cancellation marker.
                if (outcome.status === 'rejected') startCancellationMarker(targetJob)
            }).catch(() => {})
        }

        function startCleanup(targetJob, knownState) {
            if (cleanupStarted) return
            cleanupStarted = true

            const stateOutcome = knownState === undefined
                ? inspectState(targetJob)
                : Promise.resolve({ status: 'fulfilled', value: knownState })

            void stateOutcome.then(outcome => {
                if (outcome.status !== 'fulfilled') return

                if (WAITING_LIKE_STATES.has(outcome.value)) {
                    removeWaitingJob(targetJob)
                    return
                }
                if (outcome.value === 'active') {
                    startCancellationMarker(targetJob)
                }
            }).catch(() => {})
        }

        function claimTerminal(error, knownState) {
            if (closed || terminal !== null) return false
            terminal = { status: 'terminal', error }
            resolveTerminal(terminal)
            if (job !== null) startCleanup(job, knownState)
            return true
        }

        async function bounded(operation, mapFailure) {
            const operationOutcome = observeOperation(operation)
            const winner = await Promise.race([operationOutcome, terminalPromise])
            if (winner.status === 'terminal') throw winner.error
            if (winner.status === 'rejected') throw mapFailure(winner.error)
            return winner.value
        }

        function scheduleQueueWaitInspection() {
            const queueWaitAt = createdAt + (data?.mode === 'source'
                ? Math.min(queueWaitTimeoutMs, sourceQueueWaitTimeoutMs) : queueWaitTimeoutMs)
            queueTimer = setTimeout(() => {
                queueTimer = null
                const inspection = inspectQueueWait(job)
                void inspection.then(outcome => {
                    if (closed || terminal !== null || waitSettled) return
                    if (outcome.status === 'rejected') {
                        claimTerminal(publicError('REDIS_UNAVAILABLE'))
                        return
                    }
                    const { state, attemptsStarted, missing } = outcome.value
                    if (missing || attemptsStarted > 0) return
                    if (WAITING_LIKE_STATES.has(state)) {
                        claimTerminal(publicError('QUEUE_TIMEOUT'), state)
                    }
                    // Active work keeps its original absolute deadline. BullMQ terminal
                    // states are allowed to settle waitUntilFinished normally.
                }).catch(() => {})
            }, Math.max(0, queueWaitAt - clock.now()))
        }

        try {
            abortHandler = () => {
                claimTerminal(publicError('REQUEST_ABORTED'))
            }
            if (signal) signal.addEventListener('abort', abortHandler, { once: true })

            deadlineTimer = setTimeout(
                () => claimTerminal(publicError('REQUEST_TIMEOUT')),
                Math.max(0, deadlineAt - clock.now()),
            )

            if (signal?.aborted) claimTerminal(publicError('REQUEST_ABORTED'))

            const waitingCount = await bounded(
                () => getWaitingCount(),
                () => publicError('REDIS_UNAVAILABLE'),
            )
            if (waitingCount >= maxWaiting) throw publicError('QUEUE_FULL')

            const browserTaskData = withoutRequestCredentials(data)
            const payload = await bounded(
                () => codec.encodePayload(browserTaskData),
                () => internalFailure(),
            )

            const addOutcome = observeOperation(() => queue.add(
                JOB_NAME,
                {
                    version: 1,
                    payload,
                    createdAt,
                    deadlineAt,
                    requestId,
                },
                {
                    jobId: requestId,
                    // source callers already retry. Do not spend their remaining
                    // HTTP budget starting another full browser attempt here.
                    attempts: data?.mode === 'source' ? 1 : attempts,
                    backoff: { type: 'exponential', delay: backoffMs },
                    removeOnComplete: { age: 300, count: 1000 },
                    removeOnFail: { age: 86400, count: 10000 },
                },
            ))

            // An abort/deadline can win while Queue.add is in flight. If BullMQ later
            // reports the job, clean it according to its actual state without holding
            // the HTTP request open.
            void addOutcome.then(outcome => {
                if (outcome.status !== 'fulfilled' || terminal === null || job !== null) return
                job = outcome.value
                startCleanup(job)
            })

            const addWinner = await Promise.race([addOutcome, terminalPromise])
            if (addWinner.status === 'terminal') throw addWinner.error
            if (addWinner.status === 'rejected') throw publicError('REDIS_UNAVAILABLE')
            job = addWinner.value

            if (terminal !== null) {
                startCleanup(job)
                throw terminal.error
            }

            safeLog('info', () => ({
                event: 'job_enqueued',
                deadlineAt,
                remainingBudgetMs: Math.max(0, deadlineAt - clock.now()),
                requestId,
                jobId: job.id ?? requestId,
                mode: data?.mode,
                outcome: 'success',
            }))

            const remainingMs = deadlineAt - clock.now()
            if (remainingMs <= 0) {
                claimTerminal(publicError('REQUEST_TIMEOUT'))
                throw terminal.error
            }

            scheduleQueueWaitInspection()

            // We observe the wait promise even when an earlier producer timeout wins.
            // BullMQ owns its QueueEvents listener and bounds it with this absolute TTL;
            // shared QueueEvents listeners must never be removed wholesale here.
            const waitOutcome = observeOperation(() => job.waitUntilFinished(
                queueEvents,
                remainingMs,
            ))
            const waitWinner = await Promise.race([waitOutcome, terminalPromise])
            if (waitWinner.status === 'terminal') throw waitWinner.error

            waitSettled = true
            if (queueTimer !== null) {
                clearTimeout(queueTimer)
                queueTimer = null
            }

            if (waitWinner.status === 'rejected') {
                if (clock.now() >= deadlineAt) {
                    claimTerminal(publicError('REQUEST_TIMEOUT'))
                    throw terminal.error
                }
                const failure = waitFailure(waitWinner.error)
                if (data?.mode === 'source' && failure.code === 'BROWSER_TIMEOUT') {
                    failure.retryable = false
                }
                throw failure
            }

            const result = await bounded(
                () => resultStore.take(job.id ?? requestId),
                () => publicError('RESULT_UNAVAILABLE'),
            )
            if (result === null) throw publicError('RESULT_UNAVAILABLE')

            closed = true
            safeLog('info', () => ({
                event: 'queue_request_completed',
                requestId,
                jobId: job.id ?? requestId,
                mode: data?.mode,
                totalMs: Math.max(0, clock.now() - createdAt),
                outcome: 'success',
            }))
            return result
        } catch (error) {
            safeLog('error', () => ({
                event: 'queue_request_failed',
                requestId,
                jobId: job?.id ?? requestId,
                mode: data?.mode,
                totalMs: Math.max(0, clock.now() - createdAt),
                outcome: error?.code === 'REQUEST_ABORTED' ? 'aborted' : 'failure',
                errorCode: error?.code,
                error,
            }))
            throw error
        } finally {
            closed = true
            if (queueTimer !== null) clearTimeout(queueTimer)
            if (deadlineTimer !== null) clearTimeout(deadlineTimer)
            if (signal && abortHandler !== null) {
                signal.removeEventListener('abort', abortHandler)
            }
        }
    }

    return { submit }
}

module.exports = { createJobProducer }
