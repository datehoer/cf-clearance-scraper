const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

// Opt-in local artifacts only. Never put screenshots, page text or paths in logs.
function createChallengeSampler({ directory, cooldownMs = 60000, maxFiles = 5, timeoutMs = 1500 } = {}) {
    let nextSampleAt = 0
    return {
        async capture(page) {
            if (!directory || Date.now() < nextSampleAt) return null
            nextSampleAt = Date.now() + cooldownMs
            let timer
            try {
                const buffer = await Promise.race([
                    page.screenshot({ type: 'png' }),
                    new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs) }),
                ])
                if (!buffer) return null
                await fs.mkdir(directory, { recursive: true, mode: 0o700 })
                const id = `cf-source-${randomUUID()}.png`
                await fs.writeFile(path.join(directory, id), buffer, { mode: 0o600 })
                const names = (await fs.readdir(directory)).filter(name => /^cf-source-[0-9a-f-]{36}\.png$/.test(name))
                const files = await Promise.all(names.map(async name => ({ name, time: (await fs.stat(path.join(directory, name))).mtimeMs })))
                files.sort((a, b) => a.name === id ? -1 : b.name === id ? 1 : b.time - a.time)
                await Promise.all(files.slice(maxFiles).map(file => fs.unlink(path.join(directory, file.name))))
                return id
            } catch (_error) {
                return null
            } finally { clearTimeout(timer) }
        },
        async discard(id) {
            if (!directory || !/^cf-source-[0-9a-f-]{36}\.png$/.test(id || '')) return
            await fs.unlink(path.join(directory, id)).catch(() => {})
        },
    }
}

// index.js loads .env after importing the runtime. Resolve configuration on the
// first request so .env-based configuration is honored too.
let defaultSampler
const challengeSampler = {
    capture(page) {
        defaultSampler ||= createChallengeSampler({ directory: process.env.SOURCE_FAILURE_SCREENSHOT_DIR })
        return defaultSampler.capture(page)
    },
    discard(id) { return defaultSampler?.discard(id) },
}
module.exports = { createChallengeSampler, challengeSampler }
