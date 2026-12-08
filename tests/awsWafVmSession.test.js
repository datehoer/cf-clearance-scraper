const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')

const { createAwsWafVmSession } = require('../src/endpoints/awsWafVmSession')

function childFixture() {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = jest.fn()
    return child
}

test('runs the VM solver in a memory-bounded child with a minimal environment', async () => {
    const child = childFixture()
    const spawn = jest.fn().mockReturnValue(child)
    const endpoint = createAwsWafVmSession({ spawn, workerPath: '/solver/worker.js' })
    const stdin = []
    child.stdin.on('data', chunk => stdin.push(chunk))

    const resultPromise = endpoint({
        url: 'https://example.com', engine: 'vm',
    }, { timeoutMs: 1000 })
    child.stdout.end(JSON.stringify({
        ok: true,
        result: { cookies: [], headers: { 'user-agent': 'agent' } },
    }))
    child.emit('close', 0)

    await expect(resultPromise).resolves.toEqual({
        cookies: [], headers: { 'user-agent': 'agent' },
    })
    expect(spawn).toHaveBeenCalledWith(process.execPath, [
        '--max-old-space-size=96', '--disable-proto=throw', '/solver/worker.js',
    ], {
        env: { LANG: 'C.UTF-8', NODE_ENV: 'production' },
        stdio: ['pipe', 'pipe', 'pipe'],
    })
    expect(JSON.parse(Buffer.concat(stdin).toString('utf8'))).toEqual({
        url: 'https://example.com',
    })
})

test('rejects proxy configuration before starting a child', async () => {
    const spawn = jest.fn()
    const endpoint = createAwsWafVmSession({ spawn, workerPath: '/solver/worker.js' })

    await expect(endpoint({
        url: 'https://example.com', proxy: { host: 'proxy.test', port: 8080 },
    })).rejects.toMatchObject({
        code: 'AWS_WAF_VM_PROXY_UNSUPPORTED', statusCode: 400, retryable: false,
    })
    expect(spawn).not.toHaveBeenCalled()
})

test('kills the child when the request is aborted', async () => {
    const child = childFixture()
    const endpoint = createAwsWafVmSession({
        spawn: jest.fn().mockReturnValue(child), workerPath: '/solver/worker.js',
    })
    const controller = new AbortController()
    const resultPromise = endpoint(
        { url: 'https://example.com' },
        { signal: controller.signal, timeoutMs: 1000 },
    )

    controller.abort()

    let settled = false
    void resultPromise.catch(() => {}).finally(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')

    child.emit('close', null, 'SIGKILL')
    await expect(resultPromise).rejects.toMatchObject({
        code: 'REQUEST_ABORTED', statusCode: 499, retryable: false,
    })
})

test('rejects oversized or invalid child output without exposing it', async () => {
    const child = childFixture()
    const endpoint = createAwsWafVmSession({
        spawn: jest.fn().mockReturnValue(child), workerPath: '/solver/worker.js',
    })
    const resultPromise = endpoint({ url: 'https://example.com' }, { timeoutMs: 1000 })

    child.stdout.end('not-json')
    child.emit('close', 1)

    await expect(resultPromise).rejects.toMatchObject({
        message: 'AWS WAF VM solver failed',
        code: 'AWS_WAF_VM_FAILED',
        statusCode: 500,
        retryable: true,
    })
})

test.each([
    'AWS WAF signal identifier was not found',
    'AWS WAF challenge inputs were incomplete',
    'AWS WAF challenge input request failed',
])('returns the specific solver failure: %s', async reason => {
    const child = childFixture()
    const endpoint = createAwsWafVmSession({ spawn: jest.fn().mockReturnValue(child) })
    const result = endpoint({ url: 'https://example.com' }, { timeoutMs: 1000 })
    child.stdout.end(JSON.stringify({ ok: false, error: reason }))
    child.emit('close', 1)
    await expect(result).rejects.toMatchObject({
        message: reason, code: 'AWS_WAF_VM_FAILED', statusCode: 500,
    })
})

test('does not expose arbitrary worker text or stderr in public errors', async () => {
    const child = childFixture()
    const endpoint = createAwsWafVmSession({ spawn: jest.fn().mockReturnValue(child) })
    const result = endpoint({ url: 'https://example.com' }, { timeoutMs: 1000 })
    child.stdout.end(JSON.stringify({ ok: false, error: 'token=secret https://private.test' }))
    child.stderr.end('private-secret')
    child.emit('close', 1)
    await expect(result).rejects.toMatchObject({ message: 'AWS WAF VM solver failed' })
})
