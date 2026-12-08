const childProcess = require('child_process')
const {
    buildBrowserDiagnostics,
    logBrowserLaunchStart,
    logBrowserLaunchFailure,
    logBrowserLaunchSuccess,
    logBrowserDisconnected,
} = require('../src/module/browserDiagnostics')

describe('browser diagnostics logging', () => {
    const originalEnv = process.env

    beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => {})
        process.env = {
            ...originalEnv,
            CHROME_BIN: '/usr/bin/chromium',
            CHROME_PATH: '/custom/chrome',
            DISPLAY: ':99',
            HOME: '/tmp',
            PM2_HOME: '/tmp/.pm2',
        }
        jest.spyOn(childProcess, 'execFileSync').mockImplementation((command, args) => {
            const key = [command, ...args].join(' ')
            const outputs = {
                'which chromium': '/usr/bin/chromium\n',
                'which chromium-browser': '/usr/bin/chromium-browser\n',
                'which google-chrome': '/usr/bin/google-chrome\n',
                'which Xvfb': '/usr/bin/Xvfb\n',
                'chromium --version': 'Chromium 120.0.0\n',
                'chromium-browser --version': 'Chromium Browser 120.0.0\n',
                'google-chrome --version': 'Google Chrome 120.0.0\n',
                'dpkg-query -W -f=${Version} xvfb': '2:21.1.7-3+deb12u10\n',
                'df -h /tmp': 'Filesystem Size Used Avail Use% Mounted on\n/dev/root 10G 1G 9G 10% /\n',
                'df -h /dev/shm': 'Filesystem Size Used Avail Use% Mounted on\nshm 64M 0 64M 0% /dev/shm\n',
            }

            if (outputs[key]) return outputs[key]

            throw new Error(`unexpected command: ${key}`)
        })
    })

    afterEach(() => {
        console.log.mockRestore()
        childProcess.execFileSync.mockRestore()
        process.env = originalEnv
    })

    test('builds sanitized browser diagnostics from the runtime environment', () => {
        const diagnostics = buildBrowserDiagnostics({
            disableXvfb: false,
            headless: false,
            ignoreAllFlags: true,
            turnstile: true,
            customConfig: { logLevel: 'verbose' },
        })

        expect(diagnostics.process).toEqual(expect.objectContaining({
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            pid: process.pid,
            cwd: process.cwd(),
        }))
        expect(diagnostics.environment).toEqual({
            chromeBin: '/usr/bin/chromium',
            chromePath: '/custom/chrome',
            display: ':99',
            home: '/tmp',
            pm2Home: '/tmp/.pm2',
        })
        expect(diagnostics.launch).toEqual(expect.objectContaining({
            disableXvfb: false,
            headless: false,
            ignoreAllFlags: true,
            turnstile: true,
            customConfig: expect.objectContaining({ logLevel: 'verbose' }),
        }))
        expect(diagnostics.executables.chromium).toEqual({ ok: true, output: '/usr/bin/chromium' })
        expect(diagnostics.executables.xvfb).toEqual({ ok: true, output: '/usr/bin/Xvfb' })
        expect(diagnostics.versions.chromium).toEqual({ ok: true, output: 'Chromium 120.0.0' })
        expect(diagnostics.versions.xvfb).toEqual({ ok: true, output: '2:21.1.7-3+deb12u10' })
        expect(diagnostics.filesystem.tmp.output).toContain('/dev/root')
    })

    test('logs browser launch start and success details', () => {
        logBrowserLaunchStart({ headless: false, disableXvfb: false, attempt: 1 })
        logBrowserLaunchSuccess({ browser: true }, { headless: false, disableXvfb: false, attempt: 1 })

        expect(console.log).toHaveBeenCalledWith('[browser] launching', expect.any(String))
        expect(console.log).toHaveBeenCalledWith('[browser] launched', expect.any(String))
    })

    test('logs browser launch failure with stack and diagnostics', () => {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:12345')

        logBrowserLaunchFailure(error, { headless: false, disableXvfb: false })

        expect(console.log).toHaveBeenCalledWith('[browser] launch failed', expect.any(String))
        const failureCall = console.log.mock.calls.find(call => call[0] === '[browser] launch failed')
        const payload = JSON.parse(failureCall[1])

        expect(payload.message).toBe('connect ECONNREFUSED 127.0.0.1:12345')
        expect(payload.stack).toContain('Error: connect ECONNREFUSED 127.0.0.1:12345')
        expect(payload.diagnostics.environment.chromePath).toBe('/custom/chrome')
        expect(payload.diagnostics.launch.disableXvfb).toBe(false)
        expect(payload.diagnostics.executables.chromium.output).toBe('/usr/bin/chromium')
    })

    test('logs browser disconnect diagnostics', () => {
        logBrowserDisconnected({ headless: false, disableXvfb: false, attempt: 2 })

        expect(console.log).toHaveBeenCalledWith('[browser] disconnected', expect.any(String))
        const disconnectCall = console.log.mock.calls.find(call => call[0] === '[browser] disconnected')
        const payload = JSON.parse(disconnectCall[1])

        expect(payload.diagnostics.launch.attempt).toBe(2)
    })
})
