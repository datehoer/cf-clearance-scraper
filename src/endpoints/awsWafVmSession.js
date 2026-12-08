const path = require('node:path')
const { spawn: defaultSpawn } = require('node:child_process')
const { failureMessage } = require('../awsWafVm/failureMessage')

const DEFAULT_TIMEOUT_MS = 60000
const MAX_OUTPUT_BYTES = 1024 * 1024

function serviceError(message, { code, statusCode, retryable, cause } = {}) {
    const error = cause === undefined ? new Error(message) : new Error(message, { cause })
    error.code = code
    error.statusCode = statusCode
    error.retryable = retryable
    return error
}

function timeoutError() {
    return serviceError('AWS WAF VM solver timed out', {
        code: 'AWS_WAF_VM_TIMEOUT', statusCode: 504, retryable: true,
    })
}

function abortedError() {
    return serviceError('AWS WAF VM solver request was cancelled', {
        code: 'REQUEST_ABORTED', statusCode: 499, retryable: false,
    })
}

function solverError(cause) {
    return serviceError(failureMessage(cause?.message), {
        code: 'AWS_WAF_VM_FAILED', statusCode: 500, retryable: true, cause,
    })
}

function unsupportedProxyError() {
    return serviceError('AWS WAF VM engine does not support proxy', {
        code: 'AWS_WAF_VM_PROXY_UNSUPPORTED', statusCode: 400, retryable: false,
    })
}

function normalizeTimeout(value) {
    return Number.isFinite(value) && value > 0
        ? Math.min(Math.trunc(value), DEFAULT_TIMEOUT_MS)
        : DEFAULT_TIMEOUT_MS
}

function createAwsWafVmSession({ spawn = defaultSpawn, workerPath } = {}) {
    const executable = process.execPath
    const script = workerPath || path.join(__dirname, '..', 'awsWafVm', 'worker.js')

    return function awsWafVmSession(data, { signal, timeoutMs } = {}) {
        if (!data?.url) return Promise.reject(new Error('Missing url parameter'))
        if (data.proxy) return Promise.reject(unsupportedProxyError())
        if (signal?.aborted) return Promise.reject(abortedError())

        return new Promise((resolve, reject) => {
            const child = spawn(executable, [
                '--max-old-space-size=96',
                '--disable-proto=throw',
                script,
            ], {
                env: { LANG: 'C.UTF-8', NODE_ENV: 'production' },
                stdio: ['pipe', 'pipe', 'pipe'],
            })
            const stdout = []
            const stderr = []
            let stdoutBytes = 0
            let stderrBytes = 0
            let settled = false
            let terminationError = null

            function cleanup() {
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
            }

            function finish(error, result) {
                if (settled) return
                settled = true
                cleanup()
                if (error) reject(error)
                else resolve(result)
            }

            function terminate(error) {
                if (settled || terminationError !== null) return
                terminationError = error
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
                child.kill('SIGKILL')
            }

            const timer = setTimeout(() => terminate(timeoutError()), normalizeTimeout(timeoutMs))
            const onAbort = () => terminate(abortedError())
            signal?.addEventListener('abort', onAbort, { once: true })

            child.stdout.on('data', chunk => {
                stdoutBytes += chunk.length
                if (stdoutBytes > MAX_OUTPUT_BYTES) {
                    terminate(solverError(new Error('Solver output exceeded the size limit')))
                    return
                }
                stdout.push(chunk)
            })
            child.stderr.on('data', chunk => {
                stderrBytes += chunk.length
                if (stderrBytes <= 64 * 1024) stderr.push(chunk)
            })
            child.once('error', error => finish(solverError(error)))
            child.once('close', code => {
                if (settled) return
                if (terminationError !== null) {
                    finish(terminationError)
                    return
                }
                let payload
                try {
                    payload = JSON.parse(Buffer.concat(stdout).toString('utf8'))
                } catch (error) {
                    finish(solverError(error))
                    return
                }
                if (code !== 0 || payload?.ok !== true || !payload.result) {
                    const reason = typeof payload?.error === 'string'
                        ? payload.error.slice(0, 300)
                        : Buffer.concat(stderr).toString('utf8').slice(0, 300)
                    finish(solverError(new Error(reason || `Solver exited with code ${code}`)))
                    return
                }
                finish(null, payload.result)
            })

            child.stdin.on('error', error => terminate(solverError(error)))
            child.stdin.end(JSON.stringify({ url: data.url }))
        })
    }
}

module.exports = createAwsWafVmSession()
module.exports.createAwsWafVmSession = createAwsWafVmSession
