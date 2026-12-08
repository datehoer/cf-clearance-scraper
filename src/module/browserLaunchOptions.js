const fs = require('node:fs')

function buildBrowserLaunchOptions(env = process.env) {
    const value = String(env.BROWSER_HEADLESS || '').trim().toLowerCase()
    if (env.CAMOUFOX_PYTHON) {
        try { fs.accessSync(env.CAMOUFOX_PYTHON, fs.constants.X_OK) } catch (cause) {
            throw Object.assign(new Error('Configured Camoufox Python is not accessible', { cause }), {
                code: 'CAMOUFOX_PYTHON_INVALID',
            })
        }
    }
    if (env.CAMOUFOX_EXECUTABLE) {
        try { fs.accessSync(env.CAMOUFOX_EXECUTABLE, fs.constants.X_OK) } catch (cause) {
            throw Object.assign(new Error('Configured Camoufox executable is not accessible', { cause }), {
                code: 'CAMOUFOX_EXECUTABLE_INVALID',
            })
        }
    }
    return {
        headless: ['1', 'true', 'yes', 'on', 'new', 'shell'].includes(value),
        ...(env.CAMOUFOX_EXECUTABLE ? { executablePath: env.CAMOUFOX_EXECUTABLE } : {}),
    }
}

module.exports = { buildBrowserLaunchOptions }
