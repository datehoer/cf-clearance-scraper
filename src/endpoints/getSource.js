const {
  serviceError,
  runBrowserCleanup,
  safeClosePage,
  withBrowserContext,
} = require('../module/browserTask')
const { createBrowserPage } = require('../module/browserConnection')
const { observeChallengeActivity } = require('../module/challengeDiagnostics')
const { challengeSampler } = require('../module/challengeSamples')

// A Turnstile widget alone is not a challenge page (normal forms can contain one).
function challengeMarker(status, source, headers) {
  if (headers['cf-mitigated'] === 'challenge') return 'cf-mitigated'
  if (status === 202 && headers['x-amzn-waf-action'] === 'challenge') return 'aws-waf-challenge'
  if (/\b(?:window\.)?_cf_chl_opt\s*=/.test(source)) return 'cf-challenge-options'
  if (/<title[^>]*>\s*(?:Just a moment|Attention Required!\s*\|\s*Cloudflare)/i.test(source)
    && /(?:challenge-platform|cf-chl-|challenge-form|cf-error-details)/i.test(source)) {
    return 'cf-challenge-page'
  }
  return 'none'
}

function startSourceWait(page, url, readyClass, timeoutMs, signal, diagnostics) {
  let navigationOutcome = Promise.resolve()
  const operations = new Set()
  let latestResponse
  let ready = false
  let checking = false
  let timer
  let settled = false
  let resolveResult
  let rejectResult
  let sampleAttempted = false
  const result = new Promise((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  const detach = () => {
    clearTimeout(timer)
    page.off('request', onRequest)
    page.off('response', onResponse)
    page.off('domcontentloaded', onReady)
    signal?.removeEventListener('abort', onAbort)
  }
  const finish = (error, value) => {
    if (settled) return
    settled = true
    detach()
    if (error) rejectResult(error)
    else resolveResult(value)
  }
  const onAbort = () => finish(signal.reason || serviceError('REQUEST_ABORTED', 499, false))

  async function inspect() {
    if (settled || checking || !ready || !latestResponse) return
    checking = true
    const response = latestResponse
    try {
      const status = response.status()
      const snapshot = status === 200 && readyClass
        ? await page.evaluate(name => ({
          source: document.documentElement.outerHTML,
          ready: document.getElementsByClassName(name).length > 0,
        }), readyClass)
        : { source: await page.content(), ready: true }
      if (settled || response !== latestResponse || !ready) return
      const { source } = snapshot
      const finalUrl = page.url()
      // Requests invalidate readiness; same-document History API changes do not.
      diagnostics.finalUrl = finalUrl
      diagnostics.redirected = finalUrl !== url
      const marker = challengeMarker(status, source, response.headers())
      diagnostics.challenge = marker
      if (marker !== 'none') {
        diagnostics.challengeSeen = true
        // Capture shortly before the deadline while the page is still open.
        // Successful requests discard their sample after cleanup.
        if (!sampleAttempted && Date.now() - diagnostics.startedAt >= timeoutMs - 3000) {
          sampleAttempted = true
          const id = await challengeSampler.capture(page)
          if (id) diagnostics.screenshotId = id
        }
        return
      }
      if (!snapshot.ready) return
      finish(null, { source, code: status, status, finalUrl })
    } catch (error) {
      // A challenge can navigate again while content is being read.
      if (response !== latestResponse || !ready) return
      finish(error)
    } finally {
      checking = false
    }
  }
  const scheduleCheck = () => {
    if (settled) return
    const operation = inspect()
    operations.add(operation)
    void operation.finally(() => {
      operations.delete(operation)
      if (!settled) timer = setTimeout(scheduleCheck, 250)
    })
  }
  const onResponse = response => {
    const request = response.request()
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
    latestResponse = response
    ready = false
    diagnostics.statusCode = response.status()
    diagnostics.finalUrl = response.url()
    diagnostics.redirected = response.url() !== url
    diagnostics.challenge = challengeMarker(diagnostics.statusCode, '', response.headers())
    if (diagnostics.challenge !== 'none') diagnostics.challengeSeen = true
    if (diagnostics.firstResponseMs === undefined) {
      diagnostics.firstResponseMs = Date.now() - diagnostics.startedAt
    }
  }
  const onRequest = request => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
    // A new main document is in flight; do not capture the previous DOM.
    ready = false
    latestResponse = undefined
  }
  const onReady = () => {
    ready = true
    diagnostics.navigationMs = Date.now() - diagnostics.startedAt
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  page.on('domcontentloaded', onReady)
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  else {
    navigationOutcome = Promise.resolve().then(() => page.goto(url, {
      waitUntil: 'domcontentloaded', timeout: timeoutMs,
    })).then(response => {
      // The navigation result is the final response after HTTP redirects.
      if (response === latestResponse) onReady()
    }, error => {
      if (settled) return
      diagnostics.navigationError = String(error.message).match(/net::ERR_[A-Z_]+/)?.[0]
      const code = error.name === 'TimeoutError' ? 'BROWSER_TIMEOUT' : 'SOURCE_NAVIGATION_FAILED'
      finish(Object.assign(serviceError(code, 504, false), { cause: error }))
    })
    scheduleCheck()
  }
  return {
    result,
    navigationSettled: () => navigationOutcome,
    responsesSettled: () => Promise.allSettled([...operations]).then(() => undefined),
  }
}

async function getSource(data, {
  browser,
  signal,
  timeoutMs,
  cleanupTimeoutMs,
  metrics,
  onCleanupTimeout,
  onOperationDetached,
  onDiagnostics,
}) {
  const { url, proxy, readyClass } = data
  if (!url) throw new Error('Missing url parameter')

  const diagnostics = { startedAt: Date.now(), challenge: 'none', challengeSeen: false }
  try {
    return await withBrowserContext(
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
        const stopObserving = observeChallengeActivity(page, diagnostics)
        let primaryError
        let sourceWait
        const cleanupOptions = { cleanupTimeoutMs, metrics, onCleanupTimeout }

        try {
          sourceWait = startSourceWait(page, url, readyClass, timeoutMs, lifecycle.signal, diagnostics)
          return await sourceWait.result
        } catch (error) {
          primaryError = error
          throw error
        } finally {
          stopObserving()
          let cleanupError
          const captureCleanupError = error => {
            if (primaryError) {
              if (primaryError.cleanupError === undefined) primaryError.cleanupError = error
            } else if (cleanupError === undefined) {
              cleanupError = error
            }
          }
          if (sourceWait) {
            try {
              await runBrowserCleanup(
                'response',
                sourceWait.responsesSettled,
                cleanupOptions,
              )
            } catch (error) {
              captureCleanupError(error)
            }
          }
          try {
            await safeClosePage(page, primaryError, cleanupOptions)
          } catch (error) {
            captureCleanupError(error)
          }
          if (sourceWait) {
            try {
              await runBrowserCleanup(
                'navigation',
                sourceWait.navigationSettled,
                cleanupOptions,
              )
            } catch (error) {
              captureCleanupError(error)
            }
          }
          if (!primaryError && cleanupError) throw cleanupError
        }
      },
    )
  } catch (error) {
    if (error.code === 'BROWSER_TIMEOUT') {
      error.retryable = false
      if (diagnostics.challenge !== 'none') {
        error.code = 'SOURCE_CHALLENGE_TIMEOUT'
        error.message = error.code
      }
    }
    diagnostics.errorCode = error.code || 'SOURCE_CAPTURE_FAILED'
    throw error
  } finally {
    if (!diagnostics.errorCode && diagnostics.screenshotId) {
      await challengeSampler.discard(diagnostics.screenshotId)
      delete diagnostics.screenshotId
    }
    try {
      onDiagnostics?.({ ...diagnostics, totalMs: Date.now() - diagnostics.startedAt })
    } catch (_error) {}
  }
}

module.exports = getSource
