const { EventEmitter } = require('node:events')
const { observeChallengeActivity } = require('../src/module/challengeDiagnostics')

test('observes solver activity, failures and navigation without adding clicks', async () => {
    const page = new EventEmitter()
    const frame = {}
    page.mainFrame = () => frame
    const query = page.$$ = jest.fn().mockResolvedValue([{}])
    const evaluate = page.evaluate = jest.fn().mockResolvedValue([{ x: 1, y: 2, w: 300, h: 60 }])
    const click = jest.fn().mockResolvedValue()
    page.mouse = { click }
    const diagnostics = {}
    const stop = observeChallengeActivity(page, diagnostics)
    await page.$$('[name="cf-turnstile-response"]')
    await page.evaluate(() => [])
    await page.mouse.click(30, 40)
    page.emit('framenavigated', frame)
    page.emit('framenavigated', {})
    page.emit('pageerror', new Error('secret script error'))
    page.mainFrame = () => { throw new Error('detached') }
    expect(() => page.emit('framenavigated', frame)).not.toThrow()
    click.mockRejectedValueOnce(new Error('click failed'))
    await expect(page.mouse.click(30, 40)).rejects.toThrow('click failed')
    query.mockRejectedValueOnce(new Error('query failed'))
    await expect(page.$$('[name="cf-turnstile-response"]')).rejects.toThrow('query failed')
    expect(diagnostics).toEqual({ solverChecks: 2, controlDetections: 2, clickAttempts: 2,
        clickDispatched: 1, clickErrors: 1, solverErrors: 1, pageScriptErrors: 1, navigationsAfterClick: 1,
        requestFailures: 0, turnstileErrors: 0, turnstileTimeouts: 0,
        challengeScriptResponses: 0, challengeScript407s: 0 })
    expect(click.mock.calls).toEqual([[30, 40], [30, 40]])
    stop()
    expect(page.$$).toBe(query)
    expect(page.evaluate).toBe(evaluate)
    expect(page.mouse.click).toBe(click)
    expect(page.eventNames()).toEqual([])
})

test('counts failed requests and the Turnstile script status without recording URLs or errors', () => {
    const page = new EventEmitter()
    const diagnostics = {}
    const stop = observeChallengeActivity(page, diagnostics)
    page.emit('requestfailed', { url: () => 'https://proxy.test/?password=secret' })
    page.emit('response', { url: () => 'https://challenges.cloudflare.com/turnstile/v0/api.js?secret', status: () => 403 })
    page.emit('response', { url: () => 'https://other.test/turnstile/v0/api.js', status: () => 200 })
    expect(diagnostics).toMatchObject({ requestFailures: 1, challengeScriptStatus: 403 })
    expect(JSON.stringify(diagnostics)).not.toMatch(/secret|proxy.test|cloudflare/)
    stop()
    expect(page.eventNames()).toEqual([])
})

test('does not count late clicks after observation stops', async () => {
    const page = new EventEmitter()
    let finish
    page.mouse = { click: () => new Promise(resolve => { finish = resolve }) }
    const diagnostics = {}
    const stop = observeChallengeActivity(page, diagnostics)
    const operation = page.mouse.click(1, 2)
    stop()
    finish()
    await operation
    expect(diagnostics.clickAttempts).toBe(1)
    expect(diagnostics.clickDispatched).toBe(0)
})

test('retains SDK 407 observations when a later script response succeeds', () => {
    const page = new EventEmitter()
    const diagnostics = {}
    const stop = observeChallengeActivity(page, diagnostics)
    for (const status of [407, 200]) page.emit('response', {
        url: () => 'https://challenges.cloudflare.com/turnstile/v0/api.js?private=secret',
        status: () => status,
    })
    expect(diagnostics).toMatchObject({
        challengeScriptStatus: 200, challengeScriptResponses: 2, challengeScript407s: 1,
    })
    stop()
    page.emit('response', { url: () => 'https://challenges.cloudflare.com/turnstile/v0/api.js', status: () => 407 })
    expect(diagnostics.challengeScript407s).toBe(1)
    expect(JSON.stringify(diagnostics)).not.toContain('secret')
})

test('records only structured widget error codes and timeout callbacks', () => {
    const page = new EventEmitter()
    const diagnostics = {}
    const stop = observeChallengeActivity(page, diagnostics)
    const message = text => ({ type: () => 'debug', text: () => text })
    page.emit('console', message('turnstile:error:600010'))
    page.emit('console', message('turnstile:timeout'))
    page.emit('console', message('turnstile:error:110100'))
    page.emit('console', message('turnstile:error:password=secret'))
    page.emit('console', message('turnstile:error:110200\ntoken=secret'))
    page.emit('console', message('other:110200'))
    page.emit('console', { type: () => 'error', text: () => 'turnstile:timeout' })
    page.emit('console', { type: () => { throw new Error('detached') } })
    expect(diagnostics).toMatchObject({ turnstileErrors: 2, turnstileErrorCode: '110100', turnstileTimeouts: 1 })
    expect(JSON.stringify(diagnostics)).not.toContain('secret')
    stop()
    page.emit('console', message('turnstile:timeout'))
    expect(diagnostics.turnstileTimeouts).toBe(1)
    expect(page.eventNames()).toEqual([])
})
