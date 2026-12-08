const { buildBrowserLaunchOptions } = require('../src/module/browserLaunchOptions')

test('uses headed Camoufox defaults without Chromium fingerprint flags', () => {
    expect(buildBrowserLaunchOptions({})).toEqual({ headless: false })
})

test.each(['true', 'new', 'shell', '1'])('normalizes headless %s for Firefox', value => {
    expect(buildBrowserLaunchOptions({ BROWSER_HEADLESS: value }).headless).toBe(true)
})

test('uses an explicitly configured Camoufox executable', () => {
    expect(buildBrowserLaunchOptions({ CAMOUFOX_EXECUTABLE: process.execPath }))
        .toEqual({ headless: false, executablePath: process.execPath })
})

test('rejects a missing configured browser before launching', () => {
    expect(() => buildBrowserLaunchOptions({ CAMOUFOX_EXECUTABLE: '/nonexistent/camoufox' }))
        .toThrow(expect.objectContaining({ code: 'CAMOUFOX_EXECUTABLE_INVALID' }))
})

test('rejects a missing configured Python before launching', () => {
    expect(() => buildBrowserLaunchOptions({ CAMOUFOX_PYTHON: '/nonexistent/python' }))
        .toThrow(expect.objectContaining({ code: 'CAMOUFOX_PYTHON_INVALID' }))
})
