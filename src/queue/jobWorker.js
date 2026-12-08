const { UnrecoverableError } = require('bullmq')

function serviceError(message, { code, statusCode }) {
    const error = new Error(message)
    error.code = code
    error.statusCode = statusCode
    error.retryable = false
    return error
}

function timeoutError() {
    return serviceError('Request deadline exceeded', {
        code: 'REQUEST_TIMEOUT',
        statusCode: 504,
    })
}

function cancellationError() {
    return serviceError('Request was cancelled', {
        code: 'REQUEST_ABORTED',
        statusCode: 499,
    })
}

function invalidPayloadError() {
    return serviceError('Invalid encrypted job payload', {
        code: 'INVALID_JOB_PAYLOAD',
        statusCode: 400,
    })
}

function asBullMqError(error) {
    if (!(error instanceof Error) || error.retryable !== false) return error

    const mapped = new UnrecoverableError(error.message)
    for (const property of ['code', 'statusCode', 'retryable']) {
        if (error[property] === undefined) continue
        Object.defineProperty(mapped, property, {
            value: error[property],
            writable: true,
            configurable: true,
        })
    }
    return mapped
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

function createJobProcessor({
    codec,
    executor,
    resultStore,
    redis,
    prefix,
    clock,
    cancelPollMs,
    browserTimeoutMs = 0,
    browserCleanupTimeoutMs = 0,
    backoffMs = 0,
    metrics,
    logger,
}) {
    function safely(operation) {
        try {
            return operation()
        } catch (_error) {
            return undefined
        }
    }

    function observedNow() {
        return safely(() => clock.now())
    }

    function observedDuration(startedAt) {
        const endedAt = observedNow()
        return Number.isFinite(startedAt) && Number.isFinite(endedAt)
            ? Math.max(0, endedAt - startedAt)
            : undefined
    }

    return async function processJob(job, { signal } = {}) {
        const deadlineAt = job?.data?.deadlineAt
        let deadlineTimer = null
        let cancelTimer = null
        let cancelPollPromise = null
        let polling = false
        let stopError = null
        let resolveStop
        let persisted = false
        let removalStarted = false
        let mode
        const attempt = Number.isInteger(job?.attemptsMade) && job.attemptsMade >= 0
            ? job.attemptsMade + 1
            : 1
        let queueWaitMs
        let executionStartedAt = null
        let executionMs
        let outcome = 'failure'
        const retryBudgetMs = browserTimeoutMs + browserCleanupTimeoutMs

        function retryBudget(stage, requiredBudgetMs) {
            const remainingBudgetMs = Math.max(0, deadlineAt - clock.now())
            const decision = remainingBudgetMs >= requiredBudgetMs ? 'allowed' : 'rejected'
            const details = { mode, attempt, stage, decision, remainingBudgetMs, requiredBudgetMs }
            safely(() => metrics?.retryBudget?.(details))
            safely(() => logger?.info?.({
                event: 'worker_retry_budget', requestId: job.data.requestId,
                jobId: job.id, ...details,
            }))
            return decision === 'allowed'
        }
        const stopPromise = new Promise(resolve => {
            resolveStop = resolve
        })
        const finishWorker = safely(() => metrics?.startWorkerJob?.()) || (() => {})

        if (!Number.isFinite(deadlineAt) || deadlineAt <= clock.now()) {
            const failure = asBullMqError(timeoutError())
            safely(() => logger?.error?.({
                event: 'worker_job_failed',
                requestId: job?.data?.requestId,
                jobId: job?.id,
                mode: 'unknown',
                attempt,
                outcome: 'failure',
                errorCode: failure.code,
                error: failure,
            }))
            safely(() => metrics?.jobFailed?.({ mode: 'unknown', attempt, errorCode: failure.code }))
            safely(() => finishWorker({
                mode: 'unknown',
                attempt,
                outcome: 'failure',
                executionMs: undefined,
            }))
            throw failure
        }

        const controller = new AbortController()
        const cancelKey = `${prefix}:cancel:${job.id}`

        function stopWith(error) {
            if (stopError !== null) return
            stopError = error
            controller.abort()
            resolveStop(error)
        }

        function throwIfStopped() {
            if (stopError === null && clock.now() >= deadlineAt) {
                stopWith(timeoutError())
            }
            if (stopError !== null) throw stopError
        }

        async function waitForOutcome(outcomePromise) {
            const winner = await Promise.race([
                outcomePromise,
                stopPromise.then(error => ({ status: 'stopped', error })),
            ])

            if (winner.status === 'stopped') throw winner.error
            throwIfStopped()
            if (winner.status === 'rejected') throw winner.error
            return winner.value
        }

        async function readCancellation() {
            try {
                const value = await waitForOutcome(observeOperation(() => redis.get(cancelKey)))
                if (value !== null) {
                    throwIfStopped()
                    stopWith(cancellationError())
                }
                throwIfStopped()
            } catch (error) {
                if (stopError !== null) throw stopError
                // Redis cancellation reads are best effort until the absolute deadline wins.
            }
        }

        function scheduleCancellationPoll() {
            if (!polling || stopError !== null || cancelTimer !== null) return
            cancelTimer = setTimeout(() => {
                cancelTimer = null
                const currentPoll = readCancellation()
                    .catch(() => {})
                    .finally(() => {
                        if (cancelPollPromise === currentPoll) cancelPollPromise = null
                        scheduleCancellationPoll()
                    })
                cancelPollPromise = currentPoll
            }, cancelPollMs)
        }

        function stopCancellationPolling() {
            polling = false
            if (cancelTimer !== null) {
                clearTimeout(cancelTimer)
                cancelTimer = null
            }
        }

        function startRemoval() {
            if (removalStarted) return
            removalStarted = true
            let removal
            try {
                removal = Promise.resolve(resultStore.remove(job.id))
            } catch (_error) {
                return
            }
            removal.catch(() => {})
        }

        function removeIfLatePutSucceeds(putOutcome) {
            putOutcome
                .then(outcome => {
                    if (outcome.status === 'fulfilled') startRemoval()
                })
                .catch(() => {})
        }

        const abort = () => stopWith(signal.reason instanceof Error ? signal.reason : cancellationError())
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()

        deadlineTimer = setTimeout(
            () => stopWith(timeoutError()),
            Math.max(0, deadlineAt - clock.now()),
        )

        try {
            let decodedData
            try {
                decodedData = await waitForOutcome(
                    observeOperation(() => codec.decodePayload(job.data.payload)),
                )
            } catch (_error) {
                if (stopError !== null) throw stopError
                throw invalidPayloadError()
            }

            mode = decodedData?.mode
            queueWaitMs = observedDuration(job.data.createdAt)
            const remainingBudgetMs = Math.max(0, deadlineAt - clock.now())
            safely(() => metrics?.jobStarted?.({ mode, attempt, queueWaitMs }))
            safely(() => metrics?.observeRemainingBudget?.({ mode, attempt, remainingBudgetMs }))
            safely(() => logger?.info?.({
                event: 'worker_job_started',
                requestId: job.data.requestId,
                jobId: job.id,
                mode,
                attempt,
                queueWaitMs,
                remainingBudgetMs,
                deadlineAt,
            }))

            await readCancellation()
            throwIfStopped()
            // A delayed retry may spend its remaining budget back in the queue.
            // Check again before acquiring any browser resources.
            if (attempt > 1 && !retryBudget('before_execution', retryBudgetMs)) {
                throw serviceError('Insufficient time remaining for a retry', {
                    code: 'RETRY_BUDGET_EXHAUSTED', statusCode: 504,
                })
            }
            polling = true
            scheduleCancellationPoll()

            executionStartedAt = observedNow()
            const result = await waitForOutcome(
                observeOperation(() => executor.execute(decodedData, {
                    signal: controller.signal,
                    requestId: job.data.requestId,
                    jobId: job.id,
                    attempt,
                })),
            )
            executionMs = observedDuration(executionStartedAt)

            stopCancellationPolling()
            const inFlightPoll = cancelPollPromise
            if (inFlightPoll !== null) {
                await waitForOutcome(observeOperation(() => inFlightPoll))
            }
            await readCancellation()
            throwIfStopped()
            polling = true
            scheduleCancellationPoll()

            const putOutcome = observeOperation(() => resultStore.put(job.id, result))
            let resultMetadata
            try {
                resultMetadata = await waitForOutcome(putOutcome)
            } catch (error) {
                if (stopError !== null) removeIfLatePutSucceeds(putOutcome)
                throw error
            }
            persisted = true

            stopCancellationPolling()
            if (cancelPollPromise !== null) {
                await waitForOutcome(observeOperation(() => cancelPollPromise))
            }
            await readCancellation()
            throwIfStopped()
            outcome = 'success'
            safely(() => logger?.info?.({
                event: 'worker_job_completed',
                requestId: job.data.requestId,
                jobId: job.id,
                mode,
                attempt,
                queueWaitMs,
                executionMs,
                totalMs: observedDuration(job.data.createdAt),
                outcome,
            }))
            return resultMetadata
        } catch (error) {
            if (executionMs === undefined && executionStartedAt !== null) {
                executionMs = observedDuration(executionStartedAt)
            }
            if (persisted && stopError !== null) startRemoval()
            let failure = stopError || error
            const errorCode = failure?.code
            const attempts = Number(job.opts?.attempts) || 1
            const retryDelayMs = (Number(job.opts?.backoff?.delay) || backoffMs)
                * (job.opts?.backoff?.type === 'fixed' ? 1 : 2 ** (attempt - 1))
            if (stopError === null && failure?.retryable === true && attempt < attempts
                && !retryBudget('after_failure', retryBudgetMs + retryDelayMs)) {
                failure = serviceError('Insufficient time remaining for a retry', {
                    code: 'RETRY_BUDGET_EXHAUSTED', statusCode: 504,
                })
            }
            failure = asBullMqError(failure)
            safely(() => metrics?.jobFailed?.({ mode, attempt, errorCode }))
            safely(() => logger?.error?.({
                event: 'worker_job_failed',
                requestId: job?.data?.requestId,
                jobId: job?.id,
                mode,
                attempt,
                queueWaitMs,
                executionMs,
                totalMs: observedDuration(job.data.createdAt),
                outcome: 'failure',
                errorCode: failure?.code,
                lastErrorCode: errorCode,
                remainingBudgetMs: Math.max(0, deadlineAt - clock.now()),
                error: failure,
            }))
            throw failure
        } finally {
            stopCancellationPolling()
            signal?.removeEventListener('abort', abort)
            if (deadlineTimer !== null) clearTimeout(deadlineTimer)
            if (cancelPollPromise !== null) cancelPollPromise.catch(() => {})
            if (executionMs === undefined && executionStartedAt !== null) {
                executionMs = observedDuration(executionStartedAt)
            }
            safely(() => finishWorker({ mode, attempt, outcome, executionMs }))
        }
    }
}

module.exports = { createJobProcessor }
