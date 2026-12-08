// Playwright port of puppeteer-real-browser's Turnstile auto-clicker.
// The original `connect({ turnstile: true })` ran this loop on every page to
// click the Cloudflare Turnstile checkbox inside the challenge iframe, which
// is what resolves interactive challenges. Patchright does not ship this, so
// we reimplement it here with the same detection heuristics.

async function checkTurnstile(page, isActive = () => true) {
    // A timer cannot cancel a Playwright click. Await the whole check so a slow
    // humanized click cannot overlap the next one; the browser task owns timeout
    // and closes the page when its execution budget expires.
    try {
        const elements = await page.$$('[name="cf-turnstile-response"]')
        if (!isActive()) return false
        if (elements.length <= 0) {
            // No response field yet: find the Turnstile checkbox by its
            // characteristic ~300px square and click it.
            const coordinates = await page.evaluate(() => {
                const coordinates = []
                document.querySelectorAll('div').forEach(item => {
                    try {
                        const itemCoordinates = item.getBoundingClientRect()
                        const itemCss = window.getComputedStyle(item)
                        if (itemCss.margin === '0px' && itemCss.padding === '0px' && itemCoordinates.width > 290 && itemCoordinates.width <= 310 && !item.querySelector('*')) {
                            coordinates.push({ x: itemCoordinates.x, y: itemCoordinates.y, w: itemCoordinates.width, h: itemCoordinates.height })
                        }
                    } catch (_err) {}
                })
                if (coordinates.length <= 0) {
                    document.querySelectorAll('div').forEach(item => {
                        try {
                            const itemCoordinates = item.getBoundingClientRect()
                            if (itemCoordinates.width > 290 && itemCoordinates.width <= 310 && !item.querySelector('*')) {
                                coordinates.push({ x: itemCoordinates.x, y: itemCoordinates.y, w: itemCoordinates.width, h: itemCoordinates.height })
                            }
                        } catch (_err) {}
                    })
                }
                return coordinates
            })

            for (const item of coordinates) {
                if (!isActive()) return false
                try {
                    const x = item.x + 30
                    const y = item.y + item.h / 2
                    await page.mouse.click(x, y)
                } catch (_err) {}
            }
            return true
        }

        for (const element of elements) {
            if (!isActive()) return false
            try {
                const parentElement = await element.evaluateHandle(el => el.parentElement)
                await parentElement.scrollIntoViewIfNeeded({ timeout: 1000 })
                const box = await parentElement.boundingBox()
                const x = box.x + 30
                const y = box.y + box.height / 2
                if (!isActive()) return false
                await page.mouse.click(x, y)
            } catch (_err) {}
        }
        return true
    } catch (_err) {
        return false
    }
}

function startTurnstileSolver(page) {
    let active = true
    let timer = null
    let wake = null
    const stop = () => {
        active = false
        if (timer) {
            clearTimeout(timer)
            timer = null
        }
        wake?.()
        wake = null
    }
    page.on('close', stop)

    const loop = async () => {
        while (active) {
            await checkTurnstile(page, () => active).catch(() => {})
            if (!active) break
            await new Promise(resolve => {
                wake = resolve
                timer = setTimeout(() => {
                    timer = null
                    wake = null
                    resolve()
                }, 1000)
            })
        }
    }
    void loop()

    return stop
}

module.exports = { checkTurnstile, startTurnstileSolver }
