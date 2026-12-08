const DEFAULT_MAX_STRING_LENGTH = 512
const SAFE_FIELDS = Object.freeze([
    'event',
    'requestId',
    'jobId',
    'mode',
    'attempt',
    'queueWaitMs',
    'executionMs',
    'totalMs',
    'outcome',
    'statusCode',
    'upstreamStatus',
    'exitCode',
    'errorCode',
    'errorName',
    'component',
    'signal',
    'step',
    'message',
    'waitingJobs',
    'delayedJobs',
    'redisMemoryRatio',
    'browserReady',
    'challenge',
    'navigationError',
    'navigationMs',
    'firstResponseMs',
    'solverChecks',
    'controlDetections',
    'clickAttempts',
    'clickDispatched',
    'clickErrors',
    'solverErrors',
    'pageScriptErrors',
    'navigationsAfterClick',
    'screenshotId',
    'remainingBudgetMs',
    'requiredBudgetMs',
    'deadlineAt',
    'stage',
    'decision',
    'lastErrorCode',
    'reason',
    'memoryUsedBytes',
    'memoryLimitBytes',
    'browserGeneration',
    'requestFailures',
    'challengeScriptStatus',
    'challengeScriptResponses',
    'challengeScript407s',
    'scriptLoadMs',
    'tokenWaitMs',
    'turnstileErrors',
    'turnstileTimeouts',
    'turnstileErrorCode',
])
const NUMERIC_FIELDS = new Set([
    'upstreamStatus',
    'exitCode',
    'attempt',
    'queueWaitMs',
    'executionMs',
    'totalMs',
    'statusCode',
    'waitingJobs',
    'delayedJobs',
    'redisMemoryRatio',
    'navigationMs',
    'firstResponseMs',
    'solverChecks',
    'controlDetections',
    'clickAttempts',
    'clickDispatched',
    'clickErrors',
    'solverErrors',
    'pageScriptErrors',
    'navigationsAfterClick',
    'remainingBudgetMs',
    'requiredBudgetMs',
    'deadlineAt',
    'memoryUsedBytes',
    'memoryLimitBytes',
    'browserGeneration',
    'requestFailures',
    'challengeScriptStatus',
    'challengeScriptResponses',
    'challengeScript407s',
    'scriptLoadMs',
    'tokenWaitMs',
    'turnstileErrors',
    'turnstileTimeouts',
])

function ownValue(object, key) {
    try {
        return object && Object.hasOwn(object, key) ? object[key] : undefined
    } catch (_error) {
        return undefined
    }
}

function sanitizeString(value, maxLength) {
    if (typeof value !== 'string') return undefined
    if (/<\/?(?:html|head|body|script|style|iframe|div|span)(?:\s|>)/iu.test(value)) {
        return '[redacted-html]'
    }
    const redacted = value
        .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, '[redacted-url]')
        .replace(/\b(?:Bearer|Basic)\s+\S+/giu, '[redacted-authorization]')
        .replace(/\b(password|passwd|authorization|cookie|token|client[_-]?key|auth[_-]?token|encryption[_-]?key|payload|html|source)\s*[=:]\s*\S+/giu, '$1=[redacted]')
        .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    return redacted.slice(0, maxLength)
}

function safeNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function safeUrl(value) {
    if (typeof value !== 'string') return null
    try {
        const parsed = new URL(value)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
        return { origin: parsed.origin, hostname: parsed.hostname }
    } catch (_error) {
        return null
    }
}

function extractError(value, maxLength) {
    if (!(value instanceof Error)) return {}
    return {
        errorName: sanitizeString(value.name, maxLength),
        errorCode: sanitizeString(ownValue(value, 'code'), maxLength),
    }
}

function createLogger({
    writer = line => process.stdout.write(line),
    clock = { now: Date.now },
    pod = process.env.HOSTNAME || 'unknown',
    maxStringLength = DEFAULT_MAX_STRING_LENGTH,
} = {}) {
    const stringLimit = Number.isInteger(maxStringLength) && maxStringLength > 0
        ? maxStringLength
        : DEFAULT_MAX_STRING_LENGTH

    function write(level, input) {
        try {
            const source = input && typeof input === 'object' ? input : {}
            const entry = {
                timestamp: safeNumber(clock?.now?.()) ?? Date.now(),
                level,
                pod: sanitizeString(String(pod), stringLimit) || 'unknown',
            }

            for (const field of SAFE_FIELDS) {
                const value = ownValue(source, field)
                if (value === undefined) continue
                if (field === 'turnstileErrorCode'
                    && (typeof value !== 'string' || value.length !== 6 || !/^[0-9]{6}$/u.test(value))) continue
                const sanitized = NUMERIC_FIELDS.has(field)
                    ? safeNumber(value)
                    : sanitizeString(value, stringLimit)
                if (sanitized !== undefined) entry[field] = sanitized
            }

            const error = input instanceof Error ? input : ownValue(source, 'error')
            Object.assign(entry, extractError(error, stringLimit))

            const parsedUrl = safeUrl(ownValue(source, 'url'))
            if (parsedUrl !== null) {
                entry.urlOrigin = parsedUrl.origin
                entry.urlHostname = parsedUrl.hostname
            }
            // Retain only origins, including for redirects; paths can carry secrets.
            const finalUrl = safeUrl(ownValue(source, 'finalUrl'))
            if (finalUrl !== null) {
                entry.finalUrlOrigin = finalUrl.origin
                entry.finalUrlHostname = finalUrl.hostname
            }
            for (const field of ['challengeSeen', 'redirected']) {
                if (typeof ownValue(source, field) === 'boolean') entry[field] = ownValue(source, field)
            }

            const line = `${JSON.stringify(entry)}\n`
            if (typeof writer === 'function') writer(line)
            else if (typeof writer?.write === 'function') writer.write(line)
        } catch (_error) {
            // Logging is best effort and must never affect application behavior.
        }
    }

    return Object.freeze({
        debug: input => write('debug', input),
        info: input => write('info', input),
        warn: input => write('warn', input),
        error: input => write('error', input),
    })
}

module.exports = { createLogger }
