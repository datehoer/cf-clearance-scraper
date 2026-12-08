const http = require('node:http')
const getSource = require('../src/endpoints/getSource')
const { connectBrowser } = require('../src/module/browserConnection')
const { buildBrowserLaunchOptions } = require('../src/module/browserLaunchOptions')
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') })

const browserTests = process.env.RUN_SOURCE_BROWSER_INTEGRATION === 'true' ? describe : describe.skip

browserTests('source capture with real Camoufox and loopback fixtures', () => {
    let browser
    let server
    let origin
    let baselineContexts
    let baselinePages
    beforeAll(async () => {
        server = http.createServer((req, res) => {
            if (req.url === '/hang') return
            if (req.url.startsWith('/redirect/')) {
                res.writeHead(Number(req.url.split('/')[2]), { location: `/status/${req.url.split('/')[3]}` })
                res.end()
                return
            }
            res.setHeader('content-type', 'text/html')
            if (req.url.startsWith('/history/')) {
                res.end(`<script>history.${req.url.split('/')[2]}({}, '', '/canonical')</script><body>History document</body>`)
                return
            }
            if (req.url === '/challenge' || req.url === '/clearing') {
                res.writeHead(403, { 'cf-mitigated': 'challenge' })
                res.end('<title>Just a moment...</title><script>window._cf_chl_opt = {};</script>'
                    + (req.url === '/clearing' ? '<script>setTimeout(() => location.href = "/status/200", 400)</script>' : ''))
                return
            }
            if (req.url === '/aws-clearing' && !req.headers.cookie?.includes('ready=1')) {
                res.writeHead(202, { 'x-amzn-waf-action': 'challenge' })
                res.end('<script>setTimeout(() => { document.cookie = "ready=1"; location.reload() }, 400)</script>')
                return
            }
            if (req.url === '/render') {
                res.end('<body>Shell<script>setTimeout(() => { const node = document.createElement("p");'
                    + 'node.className = "details--data"; node.textContent = "Rendered"; document.body.append(node) }, 400)</script></body>')
                return
            }
            res.statusCode = Number(req.url.split('/')[2]) || 200
            res.end(`<html><body>Fixture status ${res.statusCode}</body></html>`)
        })
        server.requestTimeout = 5000
        server.headersTimeout = 5000
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        origin = `http://127.0.0.1:${server.address().port}`
        const options = buildBrowserLaunchOptions(process.env)
        ;({ browser } = await connectBrowser(options))
        baselineContexts = browser.contexts().length
        baselinePages = browser.contexts().flatMap(context => context.pages()).length
    }, 40000)

    afterAll(async () => {
        await browser?.close()
        server?.closeAllConnections()
        if (server) await new Promise(resolve => server.close(resolve))
    }, 10000)

    afterEach(async () => {
        expect(browser.contexts()).toHaveLength(baselineContexts)
        expect(browser.contexts().flatMap(context => context.pages())).toHaveLength(baselinePages)
    })

    const run = (path, options = {}, data = {}) => getSource({ url: `${origin}${path}`, ...data }, {
        browser, timeoutMs: 10000, cleanupTimeoutMs: 500, ...options,
    })

    test.each([200, 202, 300, 302, 403, 404, 410, 500])('returns real HTTP %s and its HTML', async status => {
        const result = await run(`/status/${status}`)
        expect(result).toMatchObject({ code: status, status, finalUrl: `${origin}/status/${status}` })
        expect(result.source).toContain(`Fixture status ${status}`)
    }, 12000)

    test.each([[301, 200], [302, 200], [307, 200], [308, 200], [301, 410]])('follows HTTP %s to final status %s', async (status, finalStatus) => {
        expect(await run(`/redirect/${status}/${finalStatus}`)).toMatchObject({
            code: finalStatus, status: finalStatus, finalUrl: `${origin}/status/${finalStatus}`,
        })
    }, 12000)

    test.each(['replaceState', 'pushState'])('returns final URL after history.%s', async method => {
        const result = await run(`/history/${method}`)
        expect(result).toMatchObject({ code: 200, finalUrl: `${origin}/canonical` })
        expect(result.source).toContain('History document')
    }, 12000)

    test('waits for a challenge page to navigate to normal content', async () => {
        expect(await run('/clearing')).toMatchObject({ code: 200, finalUrl: `${origin}/status/200` })
    }, 12000)

    test('waits for the AWS challenge page to reload the exact URL', async () => {
        const result = await run('/aws-clearing')
        expect(result).toMatchObject({ code: 200, finalUrl: `${origin}/aws-clearing` })
        expect(result.source).toContain('Fixture status 200')
    }, 12000)

    test('waits for source content rendered after the 200 response', async () => {
        const result = await run('/render', {}, { readyClass: 'details--data' })
        expect(result.code).toBe(200)
        expect(result.source).toContain('<p class="details--data">Rendered</p>')
    }, 12000)

    test('reports an unresolved challenge without returning its HTML', async () => {
        await expect(run('/challenge', { timeoutMs: 1200 })).rejects.toMatchObject({
            code: 'SOURCE_CHALLENGE_TIMEOUT', retryable: false,
        })
    }, 4000)

    test('cleans up a browser navigation timeout', async () => {
        await expect(run('/hang', { timeoutMs: 1200 })).rejects.toMatchObject({
            code: 'BROWSER_TIMEOUT', retryable: false,
        })
    }, 4000)

    test('cleans up a cancelled navigation', async () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 500)
        try {
            await expect(run('/hang', { signal: controller.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
        } finally {
            clearTimeout(timer)
        }
    }, 4000)
})
