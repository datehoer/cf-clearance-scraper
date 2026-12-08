const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

function renderWidget() {
    const html = fs.readFileSync(path.join(__dirname, '../src/data/fakePage.html'), 'utf8')
        .replace('<turnstile-options>', JSON.stringify({ sitekey: 'fixture-key', action: 'portal' }))
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)][0][1]
    const root = { setAttribute: jest.fn() }
    const body = { appendChild: jest.fn() }
    const sandbox = {
        window: {},
        document: { documentElement: root, body, createElement: () => ({}) },
        turnstile: { render: jest.fn() },
        console: { debug: jest.fn() },
    }
    vm.runInNewContext(script, sandbox)
    sandbox.window.onloadTurnstileCallback()
    return { ...sandbox, options: sandbox.turnstile.render.mock.calls[0][1], root, body }
}

test('marks SDK readiness and preserves action, token output, and automatic retries', () => {
    const { options, root, body, console } = renderWidget()
    expect(root.setAttribute).toHaveBeenCalledWith('data-turnstile-ready', 'true')
    expect(options).toMatchObject({ sitekey: 'fixture-key', action: 'portal' })
    expect(options.retry).toBeUndefined()
    options.callback('fixture-token')
    expect(body.appendChild).toHaveBeenCalledWith({ type: 'hidden', name: 'cf-response', value: 'fixture-token' })
    expect(console.debug).not.toHaveBeenCalled()
})

test('reports an SDK error and timeout without preventing a later successful callback', () => {
    const { options, body, console } = renderWidget()
    options['error-callback']('600010')
    options['timeout-callback']()
    options.callback('recovered-token')
    expect(console.debug.mock.calls).toEqual([
        ['turnstile:error:600010'], ['turnstile:timeout'],
    ])
    expect(body.appendChild).toHaveBeenCalledWith(expect.objectContaining({ value: 'recovered-token' }))
})

test('never reports arbitrary callback content as an error code', () => {
    const { options, console } = renderWidget()
    for (const value of ['password=secret', '110100\ntoken=secret', { token: 'secret' }, undefined]) {
        options['error-callback'](value)
    }
    expect(console.debug).not.toHaveBeenCalled()
})
