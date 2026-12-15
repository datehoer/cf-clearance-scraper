const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawn: defaultSpawn } = require('node:child_process')
const { cfsolveError } = require('../module/cfsolveErrors')

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024
const MAX_TIMEOUT_MS = 150000
const SESSION_TTL_MS = 300000
const MAX_SESSIONS = 128

function failure(code, message, statusCode, retryable) {
    return Object.assign(new Error(message), { code, statusCode, retryable })
}

function allowedTarget(value) {
    try {
        const url = new URL(value)
        return url.protocol === 'https:' && !url.username && !url.password
    } catch { return false }
}

function createCfsolveSource({
    spawn = defaultSpawn,
    binaryPath,
    profilePath,
    sessionTtlMs = SESSION_TTL_MS,
    maxSessions = MAX_SESSIONS,
    clock = { now: () => Date.now() },
} = {}) {
    if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 0
        || !Number.isSafeInteger(maxSessions) || maxSessions < 0) {
        throw new TypeError('Session cache limits must be nonnegative integers')
    }
    const sessions = new Map()
    const warming = new Map()
    const enabled = sessionTtlMs > 0 && maxSessions > 0
    const cancelled = signal => signal?.reason?.code === 'REQUEST_TIMEOUT'
        ? cfsolveError('CFSOLVE_TIMEOUT', { stage: 'execution' })
        : failure('REQUEST_ABORTED', 'The request was cancelled', 499, false)

    function cached(key) {
        const entry = sessions.get(key)
        if (!entry) return undefined
        if (entry.expiresAt <= clock.now()) { sessions.delete(key); return undefined }
        sessions.delete(key)
        sessions.set(key, entry)
        return entry
    }

    function store(key, result, target, observe) {
        const session = result.session
        if (!enabled || !session || typeof session.cookie !== 'string'
            || !session.cookie.startsWith('cf_clearance=') || session.cookie.length > 4096
            || /[\r\n]/.test(session.cookie) || /;\s*domain\s*=/i.test(session.cookie)
            || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= clock.now()
            || new URL(result.finalUrl).origin !== new URL(target).origin) return
        const expiresAt = Math.min(session.expiresAt, clock.now() + sessionTtlMs, clock.now() + SESSION_TTL_MS)
        sessions.delete(key)
        sessions.set(key, { cookie: session.cookie, expiresAt })
        while (sessions.size > maxSessions) { sessions.delete(sessions.keys().next().value); observe('evict') }
        observe('store')
    }

    function waitForWarm(pending, signal, deadline) {
        if (signal?.aborted) return Promise.reject(cancelled(signal))
        const remaining = deadline - clock.now()
        if (remaining <= 0) return Promise.reject(cfsolveError('CFSOLVE_TIMEOUT', { stage: 'execution' }))
        return new Promise((resolve, reject) => {
            const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
            const onAbort = () => { cleanup(); reject(cancelled(signal)) }
            const timer = setTimeout(() => { cleanup(); reject(cfsolveError('CFSOLVE_TIMEOUT', { stage: 'execution' })) }, remaining)
            signal?.addEventListener('abort', onAbort, { once: true })
            // The acquisition owner keeps its own cancellation/deadline; a waiter
            // can leave without killing another caller's native process.
            pending.then(() => { cleanup(); resolve() })
        })
    }

    function runNative(data, { signal, deadline, executable, profile, cookie }) {
        const budget = Math.min(MAX_TIMEOUT_MS, Math.floor(deadline - clock.now()))
        if (signal?.aborted) return Promise.reject(cancelled(signal))
        if (budget <= 0) return Promise.reject(cfsolveError('CFSOLVE_TIMEOUT', { stage: 'execution' }))
        return new Promise((resolve, reject) => {
            const child = spawn(executable, [], {
                cwd: path.dirname(executable),
                env: { LANG: 'C.UTF-8', CFSOLVE_PROFILE: profile },
                stdio: ['pipe', 'pipe', 'pipe'],
            })
            const chunks = []
            let bytes = 0
            let terminationError
            let settled = false
            function finish(error, value) {
                if (settled) return
                settled = true
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
                if (error) reject(error)
                else resolve(value)
            }
            function terminate(error) {
                if (settled || terminationError) return
                terminationError = error
                child.kill('SIGKILL')
            }
            const onAbort = () => terminate(cancelled(signal))
            const timer = setTimeout(() => terminate(
                cfsolveError('CFSOLVE_TIMEOUT', { stage: 'execution' })), budget)
            signal?.addEventListener('abort', onAbort, { once: true })
            child.stdout.on('data', chunk => {
                bytes += chunk.length
                if (bytes > MAX_OUTPUT_BYTES) {
                    terminate(cfsolveError('CFSOLVE_OUTPUT_TOO_LARGE', { stage: 'output' }))
                } else chunks.push(chunk)
            })
            // Never expose native diagnostics or proxy credentials in public errors.
            child.stderr.resume()
            child.once('error', () => finish(
                cfsolveError('CFSOLVE_CONFIG', { stage: 'execution' })))
            child.once('close', (code, signal) => {
                if (terminationError) return finish(terminationError)
                let payload
                try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
                if (code !== 0 || payload?.ok !== true) {
                    const errorCode = payload?.ok === false && typeof payload.errorCode === 'string'
                        ? payload.errorCode : 'CFSOLVE_PROCESS_FAILED'
                    return finish(cfsolveError(errorCode, {
                        stage: 'execution', ...payload?.errorDetails, exitCode: code, signal,
                    }))
                }
                const value = payload.result
                if (!value || typeof value.source !== 'string'
                    || !Number.isInteger(value.status) || value.status < 200 || value.status > 599
                    || value.code !== value.status) {
                    return finish(cfsolveError('CFSOLVE_INVALID_RESULT', { stage: 'output' }))
                }
                if (!allowedTarget(value.finalUrl)) {
                    return finish(cfsolveError('CFSOLVE_REDIRECT', { stage: 'final_validation' }))
                }
                if (/\b(?:window\.)?_cf_chl_opt\s*=/.test(value.source)
                    || (/<title[^>]*>\s*(?:Just a moment|Attention Required!\s*\|\s*Cloudflare)/i.test(value.source)
                        && /(?:challenge-platform|cf-chl-|challenge-form|cf-error-details)/i.test(value.source))) {
                    return finish(cfsolveError('CFSOLVE_CHALLENGE_REMAINED', { stage: 'final_validation' }))
                }
                finish(null, { source: value.source, code: value.code,
                    status: value.status, finalUrl: value.finalUrl, session: value.session })
            })
            child.stdin.on('error', () => terminate(cfsolveError('CFSOLVE_FAILED', { stage: 'input' })))
            child.stdin.end(JSON.stringify({ url: data.url, proxy: data.proxy,
                timeout_ms: budget, ...(cookie ? { cookie } : {}) }))
            if (signal?.aborted) onAbort()
        })
    }

    return async function cfsolveSource(data, { signal, timeoutMs, metrics } = {}) {
        if (!allowedTarget(data?.url)) {
            throw failure('CFSOLVE_TARGET_UNSUPPORTED', 'The cfsolve target must be a credential-free HTTPS URL', 400, false)
        }
        if (signal?.aborted) throw cancelled(signal)
        const budget = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
            ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : MAX_TIMEOUT_MS
        const executable = binaryPath || process.env.CFSOLVE_BIN || '/opt/cfsolve/cfsolve-source'
        const profile = profilePath || process.env.CFSOLVE_PROFILE || '/opt/cfsolve/profiles/safari-26-ios.json'
        const started = clock.now()
        const deadline = started + budget
        // Only CF clearance is shared. Business/login cookies never enter this
        // cache. Hash the egress credentials instead of keeping them as map keys.
        const proxy = data.proxy
        const key = createHash('sha256').update(JSON.stringify([new URL(data.url).origin, profile,
            proxy?.scheme, proxy?.host, proxy?.port, proxy?.username, proxy?.password])).digest('hex')
        const observe = event => { try { metrics?.observeCfsolveSessionCache?.(event) } catch {} }
        let outcome = 'failure'
        let status
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                let waited = false
                while (enabled && warming.has(key)) {
                    observe('wait')
                    await waitForWarm(warming.get(key), signal, deadline)
                    waited = true
                }
                const session = enabled ? cached(key) : undefined
                let result
                if (session) {
                    observe('hit')
                    try {
                        result = await runNative(data, { signal, deadline, executable, profile, cookie: session.cookie })
                    } catch (error) {
                        if (error.code !== 'CFSOLVE_CHALLENGED' || attempt > 0) throw error
                        // A concurrent request may already have installed a newer token.
                        if (sessions.get(key) === session) sessions.delete(key)
                        observe('refresh')
                        continue
                    }
                    // Cache hits never extend the original token lifetime.
                } else {
                    observe('miss')
                    const work = runNative(data, { signal, deadline, executable, profile })
                    const pending = work.then(() => undefined, () => undefined)
                    // If the first response had no clearance, these are ordinary
                    // independent URL fetches, not repeated acquisition waiters.
                    if (enabled && !waited) warming.set(key, pending)
                    try { result = await work; store(key, result, data.url, observe) }
                    finally { if (warming.get(key) === pending) warming.delete(key) }
                }
                outcome = 'success'
                status = result.status
                const { session: _privateSession, ...response } = result
                return response
            }
        } catch (error) {
            outcome = error.code === 'REQUEST_ABORTED' ? 'aborted'
                : error.code === 'CFSOLVE_TIMEOUT' ? 'timeout' : 'failure'
            throw error
        } finally {
            try { metrics?.observeCfsolveExecution?.({ outcome, status, durationMs: clock.now() - started }) } catch {}
        }
    }
}

module.exports = createCfsolveSource()
module.exports.createCfsolveSource = createCfsolveSource
module.exports.allowedTarget = allowedTarget
