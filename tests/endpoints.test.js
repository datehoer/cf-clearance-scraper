const path = require('path')

require('dotenv').config({ path: path.join(__dirname, '..', '.env') })

const REQUEST_TIMEOUT_MS = 260000
const TEST_TIMEOUT_MS = 270000

const cases = [
    {
        name: 'Scraping Page Source from Cloudflare Protection',
        body: {
            url: 'https://nopecha.com/demo/cloudflare',
            mode: 'source',
        },
    },
    {
        name: 'Creating a Turnstile Token With Site Key [min]',
        body: {
            url: 'https://turnstile.zeroclover.io/',
            siteKey: '0x4AAAAAAAEwzhD6pyKkgXC0',
            mode: 'turnstile-min',
        },
    },
    {
        name: 'Creating a Turnstile Token With Site Key [max]',
        body: {
            url: 'https://turnstile.zeroclover.io/',
            mode: 'turnstile-max',
        },
    },
    {
        name: 'Create Cloudflare WAF Session',
        body: {
            url: 'https://nopecha.com/demo/cloudflare',
            mode: 'waf-session',
        },
    },
    {
        name: 'Create AWS WAF Session Without Browser',
        body: {
            url: 'https://careers.ibm.com/en_US/careers/SearchJobs/?jobOffset=0',
            mode: 'waf-session',
            engine: 'vm',
        },
    },
]

function resolveEndpoint(baseUrl) {
    const endpoint = new URL(baseUrl)
    if (endpoint.pathname === '/' || endpoint.pathname === '') {
        endpoint.pathname = '/cf-clearance-scraper'
    }
    return endpoint.toString()
}

async function postScrape(endpoint, body) {
    const headers = { 'content-type': 'application/json' }
    if (process.env.CLIENT_KEY) headers['x-client-key'] = process.env.CLIENT_KEY

    const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let result
    try {
        result = JSON.parse(text)
    } catch {
        const contentType = response.headers.get('content-type') || 'unknown'
        const bodyBytes = Buffer.byteLength(text)
        throw new Error(
            `E2E target returned non-JSON HTTP ${response.status}; content-type=${contentType}; bodyBytes=${bodyBytes}`,
        )
    }

    expect(response.status).toBe(200)
    expect(result.code).toBe(200)
}

const describeExternal = process.env.E2E_BASE_URL ? describe : describe.skip

describeExternal('external synchronous API', () => {
    const endpoint = process.env.E2E_BASE_URL
        ? resolveEndpoint(process.env.E2E_BASE_URL)
        : null

    test.each(cases)('$name', async ({ body }) => {
        await postScrape(endpoint, body)
    }, TEST_TIMEOUT_MS)
})
