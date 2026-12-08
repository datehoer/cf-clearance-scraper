const http = require('node:http')
const { connectBrowser } = require('../src/module/browserConnection')
const { buildBrowserLaunchOptions } = require('../src/module/browserLaunchOptions')
const solveMin = require('../src/endpoints/solveTurnstile.min')
const solveMax = require('../src/endpoints/solveTurnstile.max')
const wafSession = require('../src/endpoints/wafSession')
const request = require('supertest')
const { createApp } = require('../src/app')
const { createJobExecutor } = require('../src/module/jobExecutor')
const { createRequestMetrics } = require('../src/module/requestMetrics')
const { createLogger } = require('../src/module/logger')
require('dotenv').config()

const integration = process.env.RUN_SOURCE_BROWSER_INTEGRATION === 'true' ? describe : describe.skip
integration('browser mode compatibility with local fixtures', () => {
    let browser, server, origin
    let onDeniedResponse
    const token = 'fixture-turnstile-token'
    beforeAll(async () => {
        server = http.createServer((req, res) => {
            if (req.url === '/denied') {
                res.writeHead(403, { 'content-type': 'text/html' })
                res.end('<body>Challenge denied</body>')
                return
            }
            res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'fixture=ok; Path=/' })
            if (req.url === '/below-fold') {
                res.end(`<body style="margin:0"><div style="height:1500px"></div>
                    <div style="width:300px;height:65px" onclick="window.fixtureToken='${token}'">
                      <input type="hidden" name="cf-turnstile-response">
                      <button style="width:60px;height:65px">Verify</button>
                    </div>
                    <script>window.turnstile={getResponse:()=>window.fixtureToken||''}</script>
                    </body>`)
            } else if (req.url === '/aws') {
                res.end(`<body>AWS fixture<script>window.AwsWafIntegration={getToken:()=>new Promise(resolve=>setTimeout(()=>resolve('fixture-aws-token'),100))}</script></body>`)
            } else if (req.url === '/max-no-token') {
                res.end('<body>Fixture<script>window.turnstile={getResponse:()=> ""}</script></body>')
            } else {
                res.end(`<body>Fixture<script>window.turnstile={getResponse:()=> '${token}'}</script></body>`)
            }
        })
        server.headersTimeout = server.requestTimeout = 5000
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        origin = `http://127.0.0.1:${server.address().port}`
        ;({ browser } = await connectBrowser(buildBrowserLaunchOptions(process.env)))
        const newContext = browser.newContext.bind(browser)
        browser.newContext = async (...args) => {
            const context = await newContext(...args)
            await context.route('https://httpbin.org/get', route => route.fulfill({
                contentType: 'application/json', body: JSON.stringify({ headers: { 'Accept-Language': 'en-US' } }),
            }))
            const newPage = context.newPage.bind(context)
            context.newPage = async () => {
                const page = await newPage()
                page.on('response', response => {
                    if (response.url() === `${origin}/denied`) onDeniedResponse?.()
                })
                const route = page.route.bind(page)
                page.route = async (...routeArgs) => {
                    await route(...routeArgs)
                    // Register after the endpoint's catch-all so no external service is contacted.
                    await route('https://challenges.cloudflare.com/**', request => request.fulfill({
                        status: page.url().includes('sdk-407') ? 407 : 200,
                        contentType: 'application/javascript',
                        body: `window.turnstile={render:(_el,opts)=>{
                            if(opts.sitekey==='fixture-no-token')return;
                            if(opts.sitekey==='fixture-callbacks'){
                                opts['error-callback']('600010');opts['timeout-callback']();
                                setTimeout(()=>opts.callback('${token}'),50);return;
                            }
                            opts.callback((opts.action ? opts.action+'-' : '')+'${token}')
                        }};
                        if(location.pathname.includes('slow-sdk')){
                            setTimeout(()=>window.onloadTurnstileCallback(),24000);
                        }else if(!location.pathname.includes('no-sdk'))window.onloadTurnstileCallback()`,
                    }))
                }
                return page
            }
            return context
        }
    }, 40000)
    afterAll(async () => {
        await browser?.close()
        server?.closeAllConnections()
        if (server) await new Promise(resolve => server.close(resolve))
    }, 10000)
    afterEach(() => expect(browser.contexts()).toHaveLength(0))
    const options = () => ({ browser, timeoutMs: 10000, cleanupTimeoutMs: 1000 })

    test.each([
        ['turnstile-min', '/', 'fixture-key', 200, 'completed', '2xx'],
        ['turnstile-min', '/', 'fixture-no-token', 504, 'token_wait', '2xx'],
        ['turnstile-min', '/sdk-407', 'fixture-key', 504, 'script_load', '407'],
        ['turnstile-min', '/no-sdk', 'fixture-key', 504, 'script_load', '2xx', 60000],
        ['turnstile-max', '/', undefined, 200, 'completed', 'none'],
        ['turnstile-max', '/max-no-token', undefined, 504, 'token_wait', 'none'],
    ])('API and /metrics expose real-browser phase results for %s %s %s', async (mode, pathname, siteKey, status, stage, scriptStatus, browserTimeoutMs = 6000) => {
        const metrics = createRequestMetrics()
        const lines = []
        const logger = createLogger({ writer: line => lines.push(JSON.parse(line)) })
        const executor = createJobExecutor({ browserManager: { getBrowser: () => browser },
            browserTimeoutMs, browserCleanupTimeoutMs: 1000, metrics, logger,
            endpoints: { solveTurnstileMin: solveMin, solveTurnstileMax: solveMax } })
        // Keep the API/executor/browser/metrics path real; bypass Redis transport in
        // this network-isolated browser suite (queue retries have separate coverage).
        const app = createApp({ config: {}, metrics, logger, producer: {
            submit: (data, lifecycle) => executor.execute(data, { ...lifecycle, attempt: 1 }),
        } })
        const startedAt = Date.now()
        const responseTimeoutMs = Math.min(browserTimeoutMs + 3000, 40000)
        await request(app).post('/cf-clearance-scraper').send({
            mode, url: `${origin}${pathname}`, ...(siteKey ? { siteKey } : {}),
        }).timeout({ response: responseTimeoutMs, deadline: responseTimeoutMs + 1000 }).expect(status)
        if (pathname === '/no-sdk') expect(Date.now() - startedAt).toBeLessThan(40000)
        const response = await request(app).get('/metrics').timeout(2000).expect(200)
        const outcome = status === 200 ? 'success' : 'failure'
        expect(response.text).toContain(`cf_clearance_scraper_token_attempts_total{mode="${mode}",attempt="1",outcome="${outcome}",stage="${stage}",script_status="${scriptStatus}"} 1`)
        expect(response.text).toContain(`cf_clearance_scraper_token_stage_duration_seconds_count{mode="${mode}",attempt="1",stage="navigation",outcome="${outcome}"} 1`)
        const log = lines.find(line => line.event === 'token_execution_finished')
        expect(log).toMatchObject({ stage, outcome, attempt: 1,
            challengeScriptResponses: mode === 'turnstile-min' ? 1 : 0 })
        if (status === 504) expect(log.errorCode).toBe('BROWSER_TIMEOUT')
        if (pathname === '/no-sdk') {
            expect(log.scriptLoadMs).toBeGreaterThanOrEqual(29500)
            expect(log.scriptLoadMs).toBeLessThan(35000)
        }
        if (scriptStatus === '407') {
            expect(log).toMatchObject({ challengeScript407s: 1, errorCode: 'BROWSER_TIMEOUT' })
            expect(response.text).toContain('cf_clearance_scraper_token_activity_total{mode="turnstile-min",event="script_407_responses"} 1')
        }
        expect(response.text).not.toContain(token)
    }, 45000)

    test('minimal mode accepts an SDK that becomes ready after 24 seconds', async () => {
        const onDiagnostics = jest.fn()
        await expect(solveMin({ url: `${origin}/slow-sdk`, siteKey: 'fixture-key' }, {
            ...options(), timeoutMs: 60000, onDiagnostics,
        })).resolves.toBe(token)
        const diagnostics = onDiagnostics.mock.calls[0][0]
        expect(diagnostics.stage).toBe('completed')
        expect(diagnostics.scriptLoadMs).toBeGreaterThanOrEqual(23800)
        expect(diagnostics.scriptLoadMs).toBeLessThan(30000)
    }, 35000)

    test('minimal mode fulfills the page and reads an attached hidden token', async () => {
        await expect(solveMin({ url: origin, siteKey: 'fixture-key' }, options())).resolves.toBe(token)
    }, 12000)
    test('minimal mode preserves the portal action through the real browser render', async () => {
        await expect(solveMin({ url: origin, siteKey: 'fixture-key', action: 'portal' }, options())).resolves.toBe(`portal-${token}`)
    }, 12000)
    test('minimal mode records SDK errors and timeouts while allowing token recovery', async () => {
        const onDiagnostics = jest.fn()
        await expect(solveMin({ url: origin, siteKey: 'fixture-callbacks' }, {
            ...options(), onDiagnostics,
        })).resolves.toBe(token)
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'completed', turnstileErrors: 1, turnstileErrorCode: '600010', turnstileTimeouts: 1,
            scriptLoadMs: expect.any(Number), tokenWaitMs: expect.any(Number),
        }))
    }, 12000)
    test.each([
        ['script_load', '/no-sdk', 'fixture-key'],
        ['token_wait', '/', 'fixture-no-token'],
    ])('minimal mode bounds an unfinished %s phase and cleans up the browser', async (stage, pathname, siteKey) => {
        const onDiagnostics = jest.fn()
        await expect(solveMin({ url: `${origin}${pathname}`, siteKey }, {
            ...options(), timeoutMs: 6000, onDiagnostics,
        })).rejects.toMatchObject({ code: 'BROWSER_TIMEOUT', retryable: true })
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage, [stage === 'script_load' ? 'scriptLoadMs' : 'tokenWaitMs']: expect.any(Number),
        }))
    }, 9000)
    test('full mode reads the page SDK from Camoufox main world', async () => {
        const onDiagnostics = jest.fn()
        await expect(solveMax({ url: origin }, { ...options(), onDiagnostics })).resolves.toBe(token)
        expect(onDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'completed', navigationMs: expect.any(Number), tokenWaitMs: expect.any(Number),
        }))
    }, 12000)
    test('full mode scrolls to a widget below the viewport before clicking it', async () => {
        await expect(solveMax({ url: `${origin}/below-fold` }, options())).resolves.toBe(token)
    }, 12000)
    test('WAF browser mode invokes the page SDK and returns its AWS token', async () => {
        const result = await wafSession({ url: `${origin}/aws` }, options())
        expect(result.cookies).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'aws-waf-token', value: 'fixture-aws-token' }),
        ]))
    }, 12000)
    test('WAF browser mode returns native context cookies and request headers', async () => {
        const result = await wafSession({ url: origin }, options())
        expect(result.cookies).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'fixture', value: 'ok' })]))
        expect(result.headers).toMatchObject({ 'accept-language': 'en-US', 'user-agent': expect.any(String) })
    }, 12000)

    test.each(['timeout', 'abort'])('WAF %s leaves no operation blocking browser recycle', async cause => {
        const detached = []
        const controller = new AbortController()
        let sawDeniedResponse = false
        // Exercise cancellation of the response waiter, rather than racing the
        // browser context/page startup on a fixed 500 ms timer.
        onDeniedResponse = () => {
            sawDeniedResponse = true
            if (cause === 'abort') controller.abort()
        }
        try {
            await expect(wafSession({ url: `${origin}/denied` }, {
                ...options(),
                timeoutMs: 6000,
                signal: controller.signal,
                onOperationDetached: pending => detached.push(pending),
            })).rejects.toMatchObject({ code: cause === 'abort' ? 'REQUEST_ABORTED' : 'BROWSER_TIMEOUT' })
            expect(sawDeniedResponse).toBe(true)

            let settled = false
            void Promise.allSettled(detached).then(() => { settled = true })
            await new Promise(resolve => setTimeout(resolve, 50))
            expect(settled).toBe(true)
        } finally {
            onDeniedResponse = null
        }
    }, 9000)
})
