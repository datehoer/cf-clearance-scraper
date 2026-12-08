const vm = require('node:vm')

jest.mock('../src/module/browserConnection', () => ({
    createBrowserPage: jest.fn(context => context.newPage()),
}))

const wafSession = require('../src/endpoints/wafSession')

function fixture(getToken, sdk = true) {
    const jar = [{ name: '_clinch_session', value: 'fixture', domain: 'jobs.example' }]
    const sandbox = {
        window: sdk ? { AwsWafIntegration: { getToken } } : {},
        document: { scripts: sdk ? [{ src: 'https://fixture.edge.sdk.awswaf.com/challenge.js' }] : [] },
        fetch: async () => ({ json: async () => ({ headers: { 'Accept-Language': 'en-US' } }) }),
        setTimeout, clearTimeout, Promise, AbortSignal,
    }
    const execute = fn => vm.runInNewContext(
        typeof fn === 'string' ? fn.replace(/^mw:/u, '') : `(${fn.toString()})()`, sandbox,
    )
    const page = {}
    page.addInitScript = jest.fn()
    page.waitForLoadState = jest.fn(async () => {})
    page.waitForFunction = jest.fn(async fn => execute(fn))
    page.evaluate = jest.fn(async fn => execute(fn))
    const headers = { 'user-agent': 'fixture-browser', accept: 'text/html' }
    page.waitForResponse = jest.fn(async () => ({
        status: () => 200,
        request: () => ({ allHeaders: async () => ({ ...headers }) }),
    }))
    page.goto = jest.fn(async () => {})
    const context = {
        newPage: async () => page,
        cookies: async () => [...jar],
        addCookies: jest.fn(async cookies => jar.push(...cookies)),
        close: jest.fn(async () => {}),
    }
    return { context, jar, options: { browser: { newContext: async () => context }, timeoutMs: 2000, cleanupTimeoutMs: 500 } }
}

test('does not resolve a successful page until the native AWS SDK returns its token', async () => {
    let release
    const getToken = jest.fn(() => new Promise(resolve => { release = resolve }))
    const { context, options } = fixture(getToken)
    let completed = false
    const pending = wafSession({ url: 'https://jobs.example/job/1' }, options)
        .then(result => { completed = true; return result })
    await new Promise(resolve => setImmediate(resolve))
    expect(getToken).toHaveBeenCalledTimes(1)
    expect(completed).toBe(false)
    release('native-fixture-token')
    const result = await pending
    expect(result.cookies).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'aws-waf-token', value: 'native-fixture-token' }),
    ]))
    expect(context.close).toHaveBeenCalledTimes(1)
})

test.each(['', undefined])('rejects a native AWS SDK response without a token: %s', async value => {
    const { context, options } = fixture(async () => value)
    await expect(wafSession({ url: 'https://jobs.example/job/1' }, options))
        .rejects.toThrow('AWS WAF SDK returned no token')
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('preserves a successful non-AWS session', async () => {
    const { context, options } = fixture(undefined, false)
    const result = await wafSession({ url: 'https://jobs.example/job/1' }, options)
    expect(result.cookies).toEqual([expect.objectContaining({ name: '_clinch_session' })])
    expect(result.headers).toMatchObject({ 'user-agent': 'fixture-browser', 'accept-language': 'en-US' })
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('rejects a failed native SDK call and closes its browser context', async () => {
    const { context, options } = fixture(async () => { throw new Error('fixture SDK failed') })
    await expect(wafSession({ url: 'https://jobs.example/job/1' }, options))
        .rejects.toThrow('fixture SDK failed')
    expect(context.close).toHaveBeenCalledTimes(1)
})

test('updates a cached AWS cookie without changing its domain or path', async () => {
    const { context, jar, options } = fixture(async () => 'new-fixture-token')
    jar.push({ name: 'aws-waf-token', value: 'old-fixture-token', domain: '.jobs.example', path: '/' })
    await wafSession({ url: 'https://jobs.example/job/1' }, options)
    expect(context.addCookies).toHaveBeenCalledWith([
        { name: 'aws-waf-token', value: 'new-fixture-token', domain: '.jobs.example', path: '/' },
    ])
})
