// Observe the existing solver; do not add clicks or change its decisions.
function observeChallengeActivity(page, diagnostics) {
    Object.assign(diagnostics, {
        solverChecks: 0, controlDetections: 0, clickAttempts: 0,
        clickDispatched: 0, clickErrors: 0, solverErrors: 0,
        pageScriptErrors: 0, navigationsAfterClick: 0,
        requestFailures: 0,
        turnstileErrors: 0, turnstileTimeouts: 0,
        challengeScriptResponses: 0, challengeScript407s: 0,
    })
    const originalQuery = page.$$
    const originalEvaluate = page.evaluate
    const originalClick = page.mouse?.click
    let active = true
    const count = field => { if (active) diagnostics[field] += 1 }
    const onScriptError = () => count('pageScriptErrors')
    const onRequestFailure = () => count('requestFailures')
    const onConsole = message => {
        try {
            if (!active || message.type() !== 'debug') return
            const text = message.text()
            if (text === 'turnstile:timeout') count('turnstileTimeouts')
            const match = /^turnstile:error:([0-9]{6})$/u.exec(text)
            if (match && match[0] === text) {
                count('turnstileErrors')
                diagnostics.turnstileErrorCode = match[1]
            }
        } catch (_error) {} // A console event may be detached during cleanup.
    }
    const onResponse = response => {
        try {
            const url = new URL(response.url())
            if (active && url.hostname === 'challenges.cloudflare.com'
                && /\/turnstile\/.*\/api\.js$/.test(url.pathname)) {
                diagnostics.challengeScriptStatus = response.status()
                count('challengeScriptResponses')
                if (diagnostics.challengeScriptStatus === 407) count('challengeScript407s')
            }
        } catch (_error) {} // A response may be detached during browser recycling.
    }
    const onNavigation = frame => {
        try {
            if (frame === page.mainFrame() && diagnostics.clickDispatched > 0) count('navigationsAfterClick')
        } catch (_error) {} // The main frame may already be detached during cleanup.
    }

    if (originalQuery) page.$$ = async function query(selector, ...args) {
        const solverQuery = selector === '[name="cf-turnstile-response"]'
        if (solverQuery) count('solverChecks')
        try {
            const elements = await Reflect.apply(originalQuery, this, [selector, ...args])
            if (solverQuery && elements.length > 0) count('controlDetections')
            return elements
        } catch (error) {
            if (solverQuery) count('solverErrors')
            throw error
        }
    }
    if (originalEvaluate) page.evaluate = async function evaluate(...args) {
        try {
            const result = await Reflect.apply(originalEvaluate, this, args)
            // The solver's fallback returns bounding rectangles for candidate divs.
            if (Array.isArray(result) && result.length > 0 && result.every(value =>
                value && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(value[key])))) {
                count('controlDetections')
            }
            return result
        } catch (error) {
            count('solverErrors')
            throw error
        }
    }
    if (originalClick) page.mouse.click = async function click(...args) {
        count('clickAttempts')
        try {
            const result = await Reflect.apply(originalClick, this, args)
            count('clickDispatched')
            return result
        } catch (error) {
            count('clickErrors')
            throw error
        }
    }
    page.on('pageerror', onScriptError)
    page.on('console', onConsole)
    page.on('requestfailed', onRequestFailure)
    page.on('response', onResponse)
    page.on('framenavigated', onNavigation)

    return () => {
        active = false
        if (originalQuery) page.$$ = originalQuery
        if (originalEvaluate) page.evaluate = originalEvaluate
        if (originalClick) page.mouse.click = originalClick
        page.off('pageerror', onScriptError)
        page.off('console', onConsole)
        page.off('requestfailed', onRequestFailure)
        page.off('response', onResponse)
        page.off('framenavigated', onNavigation)
    }
}

module.exports = { observeChallengeActivity }
