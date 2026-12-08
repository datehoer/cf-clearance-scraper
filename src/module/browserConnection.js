const { execFile } = require('node:child_process')
const { createRequire } = require('node:module')
const path = require('node:path')
const { startTurnstileSolver } = require('./turnstile')
const requireNative = createRequire(__filename)

function generateCamoufoxOptions(requested, timeoutMs) {
    return new Promise((resolve, reject) => {
        const child = execFile(
            process.env.CAMOUFOX_PYTHON || '/opt/camoufox/bin/python',
            [path.join(__dirname, 'camoufoxOptions.py')],
            { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
            (error, stdout) => {
                if (error) {
                    reject(Object.assign(new Error('Camoufox configuration failed'), {
                        code: 'CAMOUFOX_CONFIGURATION_FAILED', cause: error,
                    }))
                    return
                }
                try { resolve(JSON.parse(stdout)) } catch (_error) {
                    reject(Object.assign(new Error('Camoufox configuration was invalid'), {
                        code: 'CAMOUFOX_CONFIGURATION_FAILED',
                    }))
                }
            },
        )
        child.stdin.on('error', () => {})
        child.stdin.end(JSON.stringify(requested))
    })
}

function createBrowserConnector({
    firefoxClient,
    startupTimeoutMs = 30000,
    generateOptions = generateCamoufoxOptions,
} = {}) {
    return async function connectBrowser(launchOptions) {
        const started = Date.now()
        const generated = await generateOptions(launchOptions, startupTimeoutMs)
        const client = firefoxClient || requireNative(generated.playwrightPackage).firefox
        const remaining = Math.max(1, startupTimeoutMs - (Date.now() - started))
        const browser = await client.launch({ ...generated.options, timeout: remaining })
        return { browser }
    }
}

async function createBrowserPage(context) {
    const page = await context.newPage()
    startTurnstileSolver(page)
    return page
}

module.exports = {
    connectBrowser: createBrowserConnector(),
    createBrowserConnector,
    createBrowserPage,
}
