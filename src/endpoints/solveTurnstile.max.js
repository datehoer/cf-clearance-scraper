const { withBrowserContext } = require('../module/browserTask')
const { createBrowserPage } = require('../module/browserConnection')
const { evaluateMainWorld } = require('../module/mainWorld')
const { observeChallengeActivity } = require('../module/challengeDiagnostics')

async function solveTurnstileMax(data, {
  browser,
  signal,
  timeoutMs,
  cleanupTimeoutMs,
  metrics,
  onCleanupTimeout,
  onOperationDetached,
  onDiagnostics,
}) {
  const { url, proxy } = data
  if (!url) throw new Error('Missing url parameter')

  const diagnostics = { stage: 'context' }
  const startedAt = Date.now()
  let stopObserving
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
    async (context, lifecycle) => {
      const page = await createBrowserPage(context, browser)
      stopObserving = observeChallengeActivity(page, diagnostics)

      diagnostics.stage = 'navigation'
      const navigationAt = Date.now()
      try {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: timeoutMs,
        })
      } finally {
        diagnostics.navigationMs = Date.now() - navigationAt
      }
      diagnostics.stage = 'token_wait'
      // Camoufox isolates ordinary evaluations from the page's own JavaScript.
      // Read the SDK explicitly in the main world, retrying across navigation.
      const deadline = Date.now() + timeoutMs
      const tokenWaitAt = Date.now()
      try {
        while (!lifecycle.signal.aborted && Date.now() < deadline) {
          let token
          try {
            token = await evaluateMainWorld(page, () => {
              try { return window.turnstile?.getResponse() } catch (_error) { return null }
            })
          } catch (error) {
            if (page.isClosed()) throw error
          }
          if (token) {
            if (typeof token !== 'string' || token.length < 10) throw new Error('Failed to get token')
            diagnostics.stage = 'completed'
            return token
          }
          await new Promise(resolve => setTimeout(resolve, 500))
        }
        throw new Error('Failed to get token')
      } finally {
        diagnostics.tokenWaitMs = Date.now() - tokenWaitAt
      }
    },
  ).catch(error => {
    diagnostics.errorCode = error?.code
      || (error?.name === 'TimeoutError' ? 'BROWSER_TIMEOUT' : 'JOB_EXECUTION_FAILED')
    throw error
  }).finally(() => {
    try { stopObserving?.() } catch (_error) {}
    try { onDiagnostics?.({ ...diagnostics, totalMs: Date.now() - startedAt }) } catch (_error) {}
  })
}

module.exports = solveTurnstileMax
