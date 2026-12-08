const { withBrowserContext } = require('../module/browserTask')
const { createBrowserPage } = require('../module/browserConnection')
const { evaluateMainWorld } = require('../module/mainWorld')

async function acquireNativeAwsToken(page, context, url) {
  const hasSdk = await evaluateMainWorld(page, () => (
    typeof window.AwsWafIntegration?.getToken === 'function'
    || Array.from(document.scripts).some(script => /\.awswaf\.com\//.test(script.src))
  ))
  if (!hasSdk) return

  await evaluateMainWorld(page, async () => {
    const deadline = Date.now() + 10000
    while (typeof window.AwsWafIntegration?.getToken !== 'function') {
      if (Date.now() >= deadline) throw new Error('AWS WAF SDK did not become available')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  })
  const token = await evaluateMainWorld(page, async () => {
    let timer
    try {
      return await Promise.race([
        window.AwsWafIntegration.getToken(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('AWS WAF SDK token timed out')), 10000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  })
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('AWS WAF SDK returned no token')
  }
  // The SDK can return a cached token before restoring a removed cookie.
  // Keep the session API's cookie contract even in that case.
  const cookie = (await context.cookies()).find(entry => entry.name === 'aws-waf-token')
  if (!cookie || cookie.value !== token) {
    await context.addCookies([cookie
      ? { ...cookie, value: token }
      : { name: 'aws-waf-token', value: token, url: new URL(url).origin }])
  }
}

async function findAcceptLanguage(page) {
  return page.evaluate(async () => {
    const result = await fetch('https://httpbin.org/get', { signal: AbortSignal.timeout(3000) })
      .then(res => res.json())
      .then(
        res =>
          res.headers['Accept-Language'] || res.headers['accept-language'],
      )
      .catch(() => null)
    return result
  })
}

async function wafSession(data, {
  browser,
  signal,
  timeoutMs,
  cleanupTimeoutMs,
  metrics,
  onCleanupTimeout,
  onOperationDetached,
}) {
  const { url, proxy } = data
  if (!url) throw new Error('Missing url parameter')

  return withBrowserContext(
    {
      browser,
      proxy,
      signal,
      timeoutMs,
      cleanupTimeoutMs,
      metrics,
      onCleanupTimeout,
      onOperationDetached,
    },
    async context => {
      const page = await createBrowserPage(context, browser)

      const acceptLanguage = await findAcceptLanguage(page)

      // Playwright rejects its waiter when the page closes. A custom response
      // Promise can outlive a timed-out request and block browser recycling.
      const [response] = await Promise.all([
        page.waitForResponse(res => (
          [200, 302].includes(res.status()) && [url, `${url}/`].includes(res.url())
        ), { timeout: timeoutMs }),
        page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: timeoutMs,
        }),
      ])
      await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {})
      await acquireNativeAwsToken(page, context, url)
      const cookies = await context.cookies()
      const headers = await response.request().allHeaders()
      delete headers['content-type']
      delete headers['accept-encoding']
      delete headers.accept
      delete headers['content-length']
      headers['accept-language'] = acceptLanguage
      return { cookies, headers }
    },
  )
}

module.exports = wafSession
