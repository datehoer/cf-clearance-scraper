const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { createCfsolveSource } = require('../src/endpoints/cfsolveSource')
const { createRequestMetrics } = require('../src/module/requestMetrics')

const url = 'https://jobs.example.test/jobs/1'
const cookie = 'cf_clearance=fixture-token; Path=/; Secure'
function fixture(options = {}) {
    let now = 1000000
    const children = []
    const spawn = jest.fn(() => {
        const child = new EventEmitter()
        let input = ''
        for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough()
        child.stdin.on('data', chunk => { input += chunk })
        child.input = () => JSON.parse(input)
        child.kill = jest.fn(() => child.emit('close', null))
        children.push(child)
        return child
    })
    const endpoint = createCfsolveSource({ spawn, binaryPath: '/runner/cfsolve-source',
        profilePath: '/runner/profile.json', clock: { now: () => now }, ...options })
    const reply = (index, extra = {}, finalUrl = url) => {
        const child = children[index]
        child.stdout.end(JSON.stringify({ ok: true, result: { source: '<h1>Job</h1>',
            code: 200, status: 200, finalUrl, ...extra } }))
        child.emit('close', 0)
    }
    const reject = index => {
        children[index].stdout.end(JSON.stringify({ ok: false, errorCode: 'CFSOLVE_CHALLENGED',
            errorDetails: { stage: 'navigation', upstreamStatus: 403 } }))
        children[index].emit('close', 1)
    }
    return { endpoint, spawn, children, reply, reject, advance: ms => { now += ms },
        session: (expiresAt = now + 5000) => ({ cookie, expiresAt }) }
}
async function waitFor(f, count) {
    for (let n = 0; f.children.length < count && n < 50; n++) await new Promise(resolve => setImmediate(resolve))
    expect(f.children).toHaveLength(count)
}
async function warm(f, target = url) {
    const p = f.endpoint({ url: target }); f.reply(f.children.length - 1, { session: f.session() }, target)
    return p
}

test('caches only the private clearance session; each URL still gets its own native fetch', async () => {
    const f = fixture(); const first = await warm(f)
    const target = 'https://jobs.example.test/jobs/2'
    const p = f.endpoint({ url: target }); const input = f.children[1].input(); f.reply(1, {}, target)
    await expect(p).resolves.toMatchObject({ finalUrl: target })
    expect(input.cookie).toBe(cookie)
    expect(first).not.toHaveProperty('session')
    expect(first).not.toHaveProperty('cookie')
    expect(f.spawn).toHaveBeenCalledTimes(2)
})

test.each([
    ['host', { url: 'https://other.example.test/jobs/2' }],
    ['port', { url: 'https://jobs.example.test:8443/jobs/2' }],
    ['proxy route', { url, proxy: { host: 'proxy.test', port: 8080 } }],
])('does not reuse a session across %s', async (_name, input) => {
    const f = fixture(); await warm(f)
    const p = f.endpoint(input); const actual = f.children[1].input(); f.reply(1, {}, input.url); await p
    expect(actual.cookie).toBeUndefined()
})

test('proxy credentials identify separate egress sessions', async () => {
    const f = fixture(); const proxy = { host: 'proxy.test', port: 8080, username: 'session-a', password: 'fixture' }
    const p1 = f.endpoint({ url, proxy }); f.reply(0, { session: f.session() }); await p1
    const p2 = f.endpoint({ url, proxy: { ...proxy, username: 'session-b' } }); const input = f.children[1].input(); f.reply(1); await p2
    expect(input.cookie).toBeUndefined()
})

test('proxy scheme identifies a separate egress session', async () => {
    const f = fixture(); const proxy = { host: 'proxy.test', port: 8080 }
    const p1 = f.endpoint({ url, proxy: { ...proxy, scheme: 'http' } }); f.reply(0, { session: f.session() }); await p1
    const p2 = f.endpoint({ url, proxy: { ...proxy, scheme: 'https' } }); const input = f.children[1].input(); f.reply(1); await p2
    expect(input.cookie).toBeUndefined()
})

test('expires entries at their native cookie expiry', async () => {
    const f = fixture(); await warm(f); f.advance(5000)
    const p = f.endpoint({ url }); const input = f.children[1].input(); f.reply(1); await p
    expect(input.cookie).toBeUndefined()
})

test('bounds TTL and does not extend it after a cache hit', async () => {
    const f = fixture({ sessionTtlMs: 20 }); await warm(f); f.advance(15)
    const p2 = f.endpoint({ url }); const hit = f.children[1].input(); f.reply(1, { session: f.session() }); await p2
    f.advance(5)
    const p3 = f.endpoint({ url }); const expired = f.children[2].input(); f.reply(2); await p3
    expect(hit.cookie).toBe(cookie)
    expect(expired.cookie).toBeUndefined()
})

test('zero TTL disables caching for a bounded baseline comparison', async () => {
    const f = fixture({ sessionTtlMs: 0 }); await warm(f)
    const p = f.endpoint({ url }); const input = f.children[1].input(); f.reply(1); await p
    expect(input.cookie).toBeUndefined()
})

test('evicts the least recently used session at the entry limit', async () => {
    const f = fixture({ maxSessions: 1 }); await warm(f)
    await warm(f, 'https://other.example.test/jobs/1')
    const p = f.endpoint({ url }); const input = f.children[2].input(); f.reply(2); await p
    expect(input.cookie).toBeUndefined()
})

test.each([
    { cookie: 'session_id=private; Path=/', expiresAt: 1005000 },
    { cookie: cookie + '\r\nX-Injected: no', expiresAt: 1005000 },
    { cookie: cookie + '; Domain=.example.test', expiresAt: 1005000 },
    { cookie, expiresAt: 999999 },
    { cookie, expiresAt: '1005000' },
])('does not retain invalid private session metadata %#', async session => {
    const f = fixture(); const p1 = f.endpoint({ url }); f.reply(0, { session }); await p1
    const p2 = f.endpoint({ url }); const input = f.children[1].input(); f.reply(1); await p2
    expect(input.cookie).toBeUndefined()
})

test('never caches a cookie from a redirect to a different origin', async () => {
    const f = fixture(); const p1 = f.endpoint({ url }); f.reply(0, { session: f.session() }, 'https://other.example.test/'); await p1
    const p2 = f.endpoint({ url }); const input = f.children[1].input(); f.reply(1); await p2
    expect(input.cookie).toBeUndefined()
})

test('concurrent cold requests share acquisition, then fetch their own URLs', async () => {
    const f = fixture(); const p1 = f.endpoint({ url }); const target = 'https://jobs.example.test/jobs/2'
    const p2 = f.endpoint({ url: target }); const started = f.spawn.mock.calls.length
    f.reply(0, { session: f.session() }); await p1; await waitFor(f, 2)
    const input = f.children[1].input(); f.reply(1, {}, target); await p2
    expect(started).toBe(1)
    expect(input).toMatchObject({ url: target, cookie })
})

test('a denied cached session is refreshed once within the original deadline', async () => {
    const f = fixture(); await warm(f)
    const p = f.endpoint({ url }, { timeoutMs: 1000 }); const denied = f.children[1].input(); f.advance(100); f.reject(1)
    await waitFor(f, 3); const refresh = f.children[2].input(); f.reply(2, { session: f.session() }); await p
    expect(denied.cookie).toBe(cookie)
    expect(refresh.cookie).toBeUndefined()
    expect(refresh.timeout_ms).toBe(900)
})

test('a failed refresh does not loop or leave a poisoned session cached', async () => {
    const f = fixture(); await warm(f)
    const p = f.endpoint({ url }); const failure = expect(p).rejects.toMatchObject({ code: 'CFSOLVE_CHALLENGED' })
    f.reject(1); await waitFor(f, 3); f.reject(2); await failure
    const next = f.endpoint({ url }); const input = f.children[3].input(); f.reply(3); await next
    expect(input.cookie).toBeUndefined()
    expect(f.spawn).toHaveBeenCalledTimes(4)
})

test('cancelling a cache waiter does not cancel the acquisition owner', async () => {
    const f = fixture(); const owner = f.endpoint({ url }); const controller = new AbortController()
    const waiter = f.endpoint({ url }, { signal: controller.signal }); const rejected = expect(waiter).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
    controller.abort(); f.reply(0, { session: f.session() }); await owner
    // Drain any extra child from the old implementation before checking the result.
    if (f.children[1]) { f.reply(1) }
    await rejected
    expect(f.children[0].kill).not.toHaveBeenCalled()
})

test('records bounded cache events without a hostname or cookie label', async () => {
    const f = fixture(); const metrics = createRequestMetrics()
    const p1 = f.endpoint({ url }, { metrics }); f.reply(0, { session: f.session() }); await p1
    const p2 = f.endpoint({ url }, { metrics }); f.reply(1); await p2
    const text = await metrics.render()
    expect(text).toContain('cfsolve_session_cache_total{event="store"} 1')
    expect(text).toContain('cfsolve_session_cache_total{event="hit"} 1')
    expect(text).not.toContain('fixture-token')
    expect(text).not.toContain('jobs.example.test')
})

test('waiting consumes the caller deadline without spawning or cancelling the owner', async () => {
    jest.useFakeTimers()
    try {
        const f = fixture(); const owner = f.endpoint({ url }, { timeoutMs: 1000 })
        const waiter = f.endpoint({ url }, { timeoutMs: 10 })
        const rejected = expect(waiter).rejects.toMatchObject({ code: 'CFSOLVE_TIMEOUT' })
        await jest.advanceTimersByTimeAsync(11); await rejected
        f.reply(0, { session: f.session() }); await owner
        expect(f.spawn).toHaveBeenCalledTimes(1)
        expect(f.children[0].kill).not.toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
    } finally { jest.useRealTimers() }
})

test('a late stale response cannot invalidate a concurrently refreshed token', async () => {
    const f = fixture(); await warm(f)
    const p1 = f.endpoint({ url }); const p2 = f.endpoint({ url })
    f.reject(1); await waitFor(f, 4)
    const replacement = { ...f.session(), cookie: 'cf_clearance=replacement; Path=/; Secure' }
    f.reply(3, { session: replacement }); await p1
    f.reject(2); await waitFor(f, 5)
    const input = f.children[4].input(); f.reply(4); await p2
    expect(input.cookie).toBe(replacement.cookie)
    expect(f.spawn).toHaveBeenCalledTimes(5)
})

test('a non-cacheable first response does not serialize all remaining URL fetches', async () => {
    const f = fixture(); const p1 = f.endpoint({ url }); const p2 = f.endpoint({ url }); const p3 = f.endpoint({ url })
    f.reply(0); await p1
    for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
    const count = f.children.length
    f.reply(1)
    const thirdAlreadyStarted = f.children.length === 3
    if (thirdAlreadyStarted) f.reply(2)
    await p2; await waitFor(f, 3)
    if (!thirdAlreadyStarted) f.reply(2)
    await p3
    expect(count).toBe(3)
})
