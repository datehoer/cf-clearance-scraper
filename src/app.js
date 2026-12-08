const crypto = require('node:crypto')
const { STATUS_CODES } = require('node:http')

const bodyParser = require('body-parser')
const cors = require('cors')
const express = require('express')

const reqValidate = require('./module/reqValidate')
const { cfsolveDetails, publicCfsolveFallback } = require('./module/cfsolveErrors')

const PUBLIC_STATUS_CODES = new Set([429, 503, 504, 500])
const DEFAULT_PUBLIC_MESSAGES = Object.freeze({
    429: 'Too Many Requests',
    500: 'The request could not be completed',
    503: 'Service Unavailable',
    504: 'Gateway Timeout',
})

function timingSafeEqualString(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false

    const leftBuffer = Buffer.from(left)
    const rightBuffer = Buffer.from(right)
    if (leftBuffer.length !== rightBuffer.length) return false

    return crypto.timingSafeEqual(leftBuffer, rightBuffer)
}

function readClientKey(req, data) {
    return req.get('x-client-key')
        || req.get('x-api-key')
        || data?.clientKey
        || req.query?.clientKey
}

function createRequestAbortController(req, res) {
    const controller = new AbortController()
    const abort = () => {
        if (!res.writableEnded) controller.abort()
    }

    req.once('aborted', abort)
    res.once('close', abort)
    if (req.aborted) controller.abort()

    return {
        signal: controller.signal,
        cleanup() {
            req.removeListener('aborted', abort)
            res.removeListener('close', abort)
        },
    }
}

function safeLog(logger, level, entry) {
    try {
        logger?.[level]?.(entry)
    } catch (_error) {
        // Observability must never change the HTTP response.
    }
}

function metricRoute(path) {
    if (path === '/cf-clearance-scraper') return path
    if (path === '/health') return path
    if (path === '/metrics') return path
    return 'not_found'
}

function httpOutcome(statusCode, writableEnded = true) {
    if (!writableEnded) return 'aborted'
    if (statusCode >= 200 && statusCode < 400) return 'success'
    if (statusCode === 400) return 'bad_request'
    if (statusCode === 401) return 'unauthorized'
    if (statusCode === 404 || statusCode === 410) return 'not_found'
    if (statusCode === 429) return 'rejected'
    if (statusCode === 503) return 'unavailable'
    if (statusCode === 504) return 'timeout'
    if (statusCode >= 400 && statusCode < 500) return 'bad_request'
    return 'failure'
}

function bodyParseStatus(error) {
    const statusCode = Number.isInteger(error?.status)
        ? error.status
        : error?.statusCode
    return Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500
        ? statusCode
        : null
}

function handleBodyParseError(error, req, res, next) {
    if (req.aborted || error?.type === 'request.aborted') return
    const statusCode = bodyParseStatus(error)
    if (statusCode !== null) {
        res.status(statusCode).json({
            code: statusCode,
            message: STATUS_CODES[statusCode] || 'Bad Request',
        })
        return
    }
    next(error)
}

function createHttpMetricsTracking(metrics) {
    return (req, res, next) => {
        if (typeof metrics?.startHttpRequest !== 'function') {
            next()
            return
        }
        let finish
        try {
            finish = metrics.startHttpRequest({
                method: req.method,
                route: metricRoute(req.path),
            })
        } catch (_error) {
            next()
            return
        }

        if (typeof finish !== 'function') {
            next()
            return
        }

        let completed = false
        const complete = () => {
            if (completed) return
            completed = true
            res.removeListener('finish', complete)
            res.removeListener('close', complete)
            try {
                finish({
                    statusCode: res.statusCode,
                    mode: res.locals.observabilityMode,
                    outcome: httpOutcome(res.statusCode, res.writableEnded),
                })
            } catch (_error) {
                // Metrics failures must not affect request handling.
            }
        }

        res.once('finish', complete)
        res.once('close', complete)
        next()
    }
}

function createBusinessRequestTracking(requestTracker) {
    return (_req, res, next) => {
        if (typeof requestTracker?.begin !== 'function') {
            next()
            return
        }

        let completeRequest
        try {
            completeRequest = requestTracker.begin()
        } catch (_error) {
            next()
            return
        }
        if (typeof completeRequest !== 'function') {
            next()
            return
        }

        let completed = false
        const complete = () => {
            if (completed) return
            completed = true
            res.removeListener('finish', complete)
            res.removeListener('close', complete)
            try {
                completeRequest()
            } catch (_error) {
                // Tracking failures must not affect a completed response.
            }
        }

        res.once('finish', complete)
        res.once('close', complete)
        next()
    }
}

function safeHealthBoolean(health, method, fallback = false) {
    try {
        return health?.[method]?.() === true
    } catch (_error) {
        return fallback
    }
}

function publicStatus(error) {
    const statusCode = Number(error?.statusCode)
    return PUBLIC_STATUS_CODES.has(statusCode) ? statusCode : null
}

function publicMessage(error, statusCode) {
    if (typeof error?.message === 'string' && error.message.length > 0) {
        return error.message
    }
    return DEFAULT_PUBLIC_MESSAGES[statusCode]
}

function isRequestAborted(error, signal) {
    return signal.aborted
        || error?.code === 'REQUEST_ABORTED'
        || error?.statusCode === 499
}

function createApp({
    config,
    producer,
    health,
    metrics,
    logger,
    requestTracker,
    uuid = crypto.randomUUID,
    clock = { now: Date.now },
}) {
    const app = express()
    const trackBusinessRequest = createBusinessRequestTracking(requestTracker)
    const trackHttpRequest = createHttpMetricsTracking(metrics)
    const parseJson = bodyParser.json({})
    const parseUrlEncoded = bodyParser.urlencoded({ extended: true })

    app.use(cors())

    app.get('/startupz', (_req, res) => {
        const started = safeHealthBoolean(health, 'isStarted')
        res.status(started ? 200 : 503).json({ started })
    })

    app.get('/readyz', (_req, res) => {
        const ready = safeHealthBoolean(health, 'isReady')
        res.status(ready ? 200 : 503).json({ ready })
    })

    app.get('/livez', (_req, res) => {
        const live = safeHealthBoolean(health, 'isLive', true)
        res.status(200).json({ live })
    })

    app.get('/health', async (_req, res) => {
        try {
            const diagnostic = await Promise.resolve(health.snapshot())
            res.status(200).json(diagnostic)
        } catch (_error) {
            res.status(200).json({ live: true, started: false, ready: false })
        }
    })

    app.get('/metrics', async (_req, res, next) => {
        try {
            const rendered = await Promise.resolve(metrics.render())
            res.status(200).type(metrics.contentType).send(rendered)
        } catch (error) {
            next(error)
        }
    })

    async function handleScraperRequest(req, res) {
        const data = req.body
        res.locals.observabilityMode = data?.mode
        let requestStartedAt
        try {
            requestStartedAt = clock.now()
        } catch (_error) {
            requestStartedAt = undefined
        }
        const elapsedMs = () => {
            try {
                const endedAt = clock.now()
                return Number.isFinite(requestStartedAt) && Number.isFinite(endedAt)
                    ? Math.max(0, endedAt - requestStartedAt)
                    : undefined
            } catch (_error) {
                return undefined
            }
        }
        const validation = reqValidate(data)
        if (validation !== true) {
            res.status(400).json({
                code: 400,
                message: 'Bad Request',
                schema: validation,
            })
            return
        }

        if (config.clientKey) {
            const providedClientKey = readClientKey(req, data)
            if (!timingSafeEqualString(
                String(providedClientKey ?? ''),
                String(config.clientKey),
            )) {
                res.status(401).json({ code: 401, message: 'Unauthorized' })
                return
            }
        }

        if (config.authToken && !timingSafeEqualString(
            String(data.authToken ?? ''),
            String(config.authToken),
        )) {
            res.status(401).json({ code: 401, message: 'Unauthorized' })
            return
        }

        const requestAbort = createRequestAbortController(req, res)
        let requestId

        const timeoutHeader = req.get('X-Request-Timeout-Ms')
        const requestTimeoutMs = timeoutHeader === undefined ? undefined : Number(timeoutHeader)
        if (timeoutHeader !== undefined && (!/^[0-9]+$/.test(timeoutHeader)
            || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0)) {
            requestAbort.cleanup()
            res.status(400).json({ code: 400, message: 'Invalid X-Request-Timeout-Ms' })
            return
        }

        try {
            requestId = uuid()
            res.set('X-Request-ID', requestId)
            const result = await producer.submit(data, {
                signal: requestAbort.signal,
                requestId,
                ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
            })
            if (requestAbort.signal.aborted) return

            const statusCode = Number.isInteger(result?.code)
                && result.code >= 200
                && result.code <= 599
                ? result.code
                : 500

            safeLog(logger, 'info', {
                event: 'http_request_completed',
                requestId,
                jobId: requestId,
                mode: data.mode,
                statusCode,
                totalMs: elapsedMs(),
                outcome: httpOutcome(statusCode),
            })
            res.status(statusCode).send(result)
        } catch (error) {
            if (isRequestAborted(error, requestAbort.signal)) {
                safeLog(logger, 'info', {
                    event: 'http_request_aborted',
                    requestId,
                    jobId: requestId,
                    mode: data.mode,
                    totalMs: elapsedMs(),
                    outcome: 'aborted',
                })
                return
            }

            const statusCode = publicStatus(error)
            if (statusCode !== null) {
                const errorDetails = cfsolveDetails(error.code, error.errorDetails)
                const fallback = publicCfsolveFallback(error.fallback)
                if (statusCode === 429 && error.retryable === true) {
                    res.set('Retry-After', '1')
                }
                safeLog(logger, 'error', {
                    event: 'http_request_failed',
                    requestId,
                    jobId: requestId,
                    mode: data.mode,
                    statusCode,
                    totalMs: elapsedMs(),
                    outcome: httpOutcome(statusCode),
                    errorCode: error?.code,
                    ...errorDetails,
                    message: publicMessage(error, statusCode),
                    error,
                })
                res.status(statusCode).json({
                    code: statusCode,
                    message: publicMessage(error, statusCode),
                    ...(error.code ? { errorCode: error.code } : {}),
                    ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
                    ...(errorDetails ? { errorDetails } : {}),
                    ...(fallback ? { fallback, engine_used: fallback.attempted ? 'browser' : 'cfsolve' } : {}),
                })
                return
            }

            safeLog(logger, 'error', {
                event: 'http_request_failed',
                requestId,
                jobId: requestId,
                mode: data.mode,
                statusCode: 500,
                totalMs: elapsedMs(),
                outcome: 'failure',
                errorCode: 'INTERNAL_ERROR',
            })
            const fallback = publicCfsolveFallback(error?.fallback)
            res.status(500).json({ code: 500, message: 'Internal Server Error',
                ...(fallback ? { fallback, engine_used: fallback.attempted ? 'browser' : 'cfsolve' } : {}) })
        } finally {
            requestAbort.cleanup()
        }
    }

    app.post(
        '/cf-clearance-scraper',
        trackBusinessRequest,
        trackHttpRequest,
        parseJson,
        parseUrlEncoded,
        handleBodyParseError,
        handleScraperRequest,
    )

    app.use((_req, res) => {
        res.status(404).json({ code: 404, message: 'Not Found' })
    })

    app.use((error, _req, res, _next) => {
        safeLog(logger, 'error', {
            event: 'http_handler_failed',
            statusCode: 500,
            outcome: 'failure',
            errorCode: 'INTERNAL_ERROR',
        })
        if (!res.headersSent) {
            res.status(500).json({ code: 500, message: 'Internal Server Error' })
        }
    })

    return app
}

module.exports = { createApp }
