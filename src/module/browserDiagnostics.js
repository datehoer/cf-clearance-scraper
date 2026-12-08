const childProcess = require('child_process')

function readEnv(name) {
    return process.env[name] || null
}

function safeCommand(command, args = []) {
    try {
        const output = childProcess.execFileSync(command, args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 3000,
        }).trim()

        return {
            ok: true,
            output: output || null,
        }
    } catch (error) {
        return {
            ok: false,
            message: error?.message || String(error),
            status: error?.status ?? null,
            signal: error?.signal ?? null,
            stdout: error?.stdout ? String(error.stdout).trim() : null,
            stderr: error?.stderr ? String(error.stderr).trim() : null,
        }
    }
}

function sanitizeCustomConfig(customConfig = {}) {
    return {
        chromePath: customConfig.chromePath || null,
        logLevel: customConfig.logLevel || null,
        userDataDir: customConfig.userDataDir || null,
        port: customConfig.port || null,
        connectionPollInterval: customConfig.connectionPollInterval || null,
        maxConnectionRetries: customConfig.maxConnectionRetries || null,
    }
}

function sanitizeLaunchOptions(options = {}) {
    return {
        attempt: options.attempt || null,
        retryDelayMs: options.retryDelayMs || null,
        headless: options.headless ?? false,
        ignoreAllFlags: options.ignoreAllFlags ?? false,
        disableXvfb: options.disableXvfb ?? false,
        turnstile: Boolean(options.turnstile),
        args: Array.isArray(options.args) ? options.args : [],
        executablePath: options.executablePath || null,
        customConfig: sanitizeCustomConfig(options.customConfig),
    }
}

function buildBrowserDiagnostics(options = {}) {
    return {
        process: {
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            pid: process.pid,
            uid: typeof process.getuid === 'function' ? process.getuid() : null,
            gid: typeof process.getgid === 'function' ? process.getgid() : null,
            cwd: process.cwd(),
        },
        environment: {
            chromeBin: readEnv('CHROME_BIN'),
            chromePath: readEnv('CHROME_PATH'),
            display: readEnv('DISPLAY'),
            home: readEnv('HOME'),
            pm2Home: readEnv('PM2_HOME'),
        },
        launch: sanitizeLaunchOptions(options),
        executables: {
            chromium: safeCommand('which', ['chromium']),
            chromiumBrowser: safeCommand('which', ['chromium-browser']),
            googleChrome: safeCommand('which', ['google-chrome']),
            xvfb: safeCommand('which', ['Xvfb']),
        },
        versions: {
            chromium: safeCommand(options.executablePath || 'chromium', ['--version']),
            chromiumBrowser: safeCommand('chromium-browser', ['--version']),
            googleChrome: safeCommand('google-chrome', ['--version']),
            xvfb: safeCommand('dpkg-query', ['-W', '-f=${Version}', 'xvfb']),
        },
        filesystem: {
            tmp: safeCommand('df', ['-h', '/tmp']),
            devShm: safeCommand('df', ['-h', '/dev/shm']),
        },
    }
}

function stringifyPayload(payload) {
    return JSON.stringify(payload)
}

function logBrowserLaunchStart(options = {}) {
    console.log('[browser] launching', stringifyPayload({
        diagnostics: buildBrowserDiagnostics(options),
    }))
}

function logBrowserLaunchSuccess(result = {}, options = {}) {
    console.log('[browser] launched', stringifyPayload({
        hasBrowser: Boolean(result.browser),
        diagnostics: buildBrowserDiagnostics(options),
    }))
}

function logBrowserLaunchFailure(error, options = {}) {
    console.log('[browser] launch failed', stringifyPayload({
        message: error?.message || String(error),
        stack: error?.stack || null,
        diagnostics: buildBrowserDiagnostics(options),
    }))
}

function logBrowserDisconnected(options = {}) {
    console.log('[browser] disconnected', stringifyPayload({
        diagnostics: buildBrowserDiagnostics(options),
    }))
}

module.exports = {
    buildBrowserDiagnostics,
    logBrowserLaunchStart,
    logBrowserLaunchSuccess,
    logBrowserLaunchFailure,
    logBrowserDisconnected,
}
