const crypto = require('node:crypto')

const { extractConfig, extractFunctionAt } = require('./extractConfig')

const MAX_REDIRECTS = 5
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_CHALLENGE_ROUNDS = 3
const DEFAULT_REQUEST_TIMEOUT_MS = 15000
const MAX_SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_NATIVE_BUDGET_BYTES = 24 * 1024 * 1024

function randomChoice(values) {
    return values[crypto.randomInt(values.length)]
}

function browserProfile() {
    const [screenWidth, screenHeight] = randomChoice([
        [1920, 1080], [2560, 1440], [1366, 768], [1536, 864],
        [1440, 900], [1680, 1050], [1280, 720], [1600, 900],
    ])
    const chromeMajor = randomChoice(['131', '132', '133'])
    return {
        chromeMajor,
        screenWidth,
        screenHeight,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
            + 'AppleWebKit/537.36 (KHTML, like Gecko) '
            + `Chrome/${chromeMajor}.0.0.0 Safari/537.36`,
    }
}

function browserHeaders(profile) {
    return {
        'sec-ch-ua': `"Chromium";v="${profile.chromeMajor}", "Google Chrome";v="${profile.chromeMajor}", "Not-A.Brand";v="8"`,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'upgrade-insecure-requests': '1',
        'user-agent': profile.userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        'sec-fetch-site': 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-user': '?1',
        'sec-fetch-dest': 'document',
    }
}

function splitSetCookieHeader(value) {
    if (!value) return []
    return value.split(/,(?=\s*[^;,=\s]+=[^;,]*)/u)
}

function createCookieJar() {
    const cookies = new Map()

    function store(responseUrl, headers) {
        const parsedUrl = new URL(responseUrl)
        const setCookies = typeof headers.getSetCookie === 'function'
            ? headers.getSetCookie()
            : splitSetCookieHeader(headers.get('set-cookie'))
        for (const setCookie of setCookies) {
            const attributes = setCookie.split(';').map(part => part.trim())
            const separator = attributes[0].indexOf('=')
            if (separator <= 0) continue
            const name = attributes[0].slice(0, separator)
            const value = attributes[0].slice(separator + 1)
            const cookie = {
                name,
                value,
                domain: parsedUrl.hostname.toLowerCase(),
                hostOnly: true,
                path: '/',
                secure: false,
            }
            let validDomain = true
            for (const attribute of attributes.slice(1)) {
                const [rawName, ...rawValue] = attribute.split('=')
                const attributeName = rawName.toLowerCase()
                const attributeValue = rawValue.join('=').trim()
                if (attributeName === 'domain' && attributeValue) {
                    const domain = attributeValue.replace(/^\./u, '').toLowerCase()
                    // This small jar intentionally accepts Domain only for the
                    // exact response host. Supporting parent domains correctly
                    // requires a public-suffix database; exact matching keeps
                    // the solver safe without expanding its dependency surface.
                    if (domain !== parsedUrl.hostname.toLowerCase()) {
                        validDomain = false
                        break
                    }
                    cookie.domain = domain
                    cookie.hostOnly = false
                } else if (attributeName === 'path' && attributeValue) {
                    cookie.path = attributeValue
                } else if (attributeName === 'secure') {
                    cookie.secure = true
                }
            }
            if (!validDomain) continue
            cookies.set(`${cookie.domain}|${cookie.path}|${cookie.name}`, cookie)
        }
    }

    function header(requestUrl) {
        const parsedUrl = new URL(requestUrl)
        const host = parsedUrl.hostname.toLowerCase()
        return [...cookies.values()]
            .filter(cookie => (cookie.hostOnly
                ? host === cookie.domain
                : host === cookie.domain || host.endsWith(`.${cookie.domain}`)))
            .filter(cookie => parsedUrl.pathname.startsWith(cookie.path))
            .filter(cookie => !cookie.secure || parsedUrl.protocol === 'https:')
            .map(cookie => `${cookie.name}=${cookie.value}`)
            .join('; ')
    }

    return { header, store }
}

async function readBoundedBody(response) {
    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        try {
            await response.body?.cancel?.()
        } catch (_error) {}
        throw new Error('AWS WAF response exceeded the size limit')
    }

    if (!response.body) return ''
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const chunk = Buffer.from(value)
            size += chunk.length
            if (size > MAX_RESPONSE_BYTES) {
                try {
                    await reader.cancel()
                } catch (_error) {}
                throw new Error('AWS WAF response exceeded the size limit')
            }
            chunks.push(chunk)
        }
    } finally {
        reader.releaseLock()
    }
    return Buffer.concat(chunks, size).toString('utf8')
}

async function requestText(url, {
    method = 'GET', headers = {}, body, jar, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}, redirectsRemaining = MAX_REDIRECTS) {
    const requestUrl = new URL(url)
    if (!['http:', 'https:'].includes(requestUrl.protocol)) {
        throw new Error('Only HTTP(S) URLs are supported')
    }
    const requestHeaders = { ...headers }
    const cookieHeader = jar?.header(url)
    if (cookieHeader) requestHeaders.cookie = cookieHeader

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const response = await fetch(url, {
            method,
            headers: requestHeaders,
            body,
            redirect: 'manual',
            signal: controller.signal,
        })
        jar?.store(url, response.headers)

        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location')
            if (location && redirectsRemaining > 0) {
                try {
                    await response.body?.cancel?.()
                } catch (_error) {}
                const redirectUrl = new URL(location, url).href
                const preserveMethod = response.status === 307 || response.status === 308
                return requestText(redirectUrl, {
                    method: preserveMethod ? method : 'GET',
                    headers,
                    body: preserveMethod ? body : undefined,
                    jar,
                    timeoutMs,
                }, redirectsRemaining - 1)
            }
        }

        return {
            body: await readBoundedBody(response),
            headers: response.headers,
            status: response.status,
            url,
        }
    } finally {
        clearTimeout(timeout)
    }
}

function extractChallengeScriptUrl(html) {
    const sourceMatch = html.match(
        /(?:src\s*=\s*['"]|script\.src\s*=\s*['"])(https:\/\/[^'"]*\.sdk\.awswaf\.com\/[^'"]*challenge\.js[^'"]*)['"]/u,
    )
    if (sourceMatch) return sourceMatch[1]
    return html.match(
        /['"]?(https:\/\/[^'"]*awswaf\.com[^'"]*challenge[^'"]*\.js)['"]?/u,
    )?.[1] || null
}

function assertAwsWafUrl(rawUrl) {
    const parsedUrl = new URL(rawUrl)
    if (parsedUrl.protocol !== 'https:'
        || !(parsedUrl.hostname === 'awswaf.com'
            || parsedUrl.hostname.endsWith('.awswaf.com'))) {
        throw new Error('Challenge script did not use an AWS WAF host')
    }
    return parsedUrl
}

function extractChallengeInputs(script) {
    const numericMatch = script.match(
        /parseInt\(['"](\d+)['"]\).*?parseInt\(['"](\d+)['"]\)/su,
    )
    const input = script.match(/['"](eyJ[A-Za-z0-9+/=]{50,})['"]/u)?.[1] || ''
    const challengeType = script.match(/['"](h[a-f0-9]{60,})['"]/u)?.[1] || ''
    let hmac = script.match(
        /['"]hmac['"]\]?\s*[=:]\s*['"]([A-Za-z0-9+/=]+)['"]/u,
    )?.[1] || ''
    let region = ''

    if (input) {
        try {
            region = JSON.parse(Buffer.from(input, 'base64').toString('utf8')).region || ''
        } catch (_error) {}
        const suffix = script.slice(script.indexOf(input) + input.length, script.indexOf(input) + input.length + 500)
        if (!hmac) hmac = suffix.match(/=['"]([A-Za-z0-9+/]{30,50}=*)['"]/u)?.[1] || ''
        if (!region) region = suffix.match(/=['"]([a-z]{2}-[a-z]+-\d+)['"]/u)?.[1] || ''
    }
    if (!region) {
        region = script.match(
            /['"]region['"]\]?\s*[=:]\s*['"]([a-z0-9-]+)['"]/u,
        )?.[1] || ''
    }
    if (!input || !challengeType || !hmac || !region) {
        throw new Error('AWS WAF challenge inputs were incomplete')
    }

    return {
        challenge: { input, hmac, region },
        challengeType,
        difficulty: Number(numericMatch?.[1] || 0),
        memory: Number(numericMatch?.[2] || 0),
    }
}

function normalizeChallengeInputs(rawInputs, previousMemory = 0) {
    let inputs
    try {
        inputs = typeof rawInputs === 'string' ? JSON.parse(rawInputs) : rawInputs
    } catch (_error) {
        throw new Error('AWS WAF challenge inputs were incomplete')
    }
    const challenge = inputs?.challenge
    const challengeType = inputs?.challenge_type || inputs?.challengeType
    const difficulty = Number(inputs?.difficulty ?? 0)
    const suppliedMemory = Number(inputs?.memory ?? 0)
    const memory = suppliedMemory === 0 ? previousMemory : suppliedMemory
    if (!challenge || typeof challenge.input !== 'string' || !challenge.input
        || typeof challenge.region !== 'string' || !challenge.region
        || (challenge.hmac !== undefined && typeof challenge.hmac !== 'string')
        || typeof challengeType !== 'string' || !challengeType
        || !Number.isSafeInteger(difficulty) || difficulty < 0
        || !Number.isSafeInteger(memory) || memory < 0) {
        throw new Error('AWS WAF challenge inputs were incomplete')
    }
    // The initial bandwidth challenge has no HMAC; subsequent rounds can add it.
    return { challenge, challengeType, difficulty, memory }
}

function extractPageProperties(html) {
    const assignment = /\bwindow\.gokuProps\s*=\s*/u.exec(html)
    if (!assignment) return null
    try {
        const objectText = extractFunctionAt(html, assignment.index + assignment[0].length)
        const properties = JSON.parse(objectText)
        if (!properties || ['key', 'iv', 'context'].some(
            key => typeof properties[key] !== 'string' || !properties[key],
        )) throw new Error('Invalid page properties')
        return properties
    } catch (_error) {
        throw new Error('AWS WAF challenge inputs were incomplete')
    }
}

let crcTable
function crc32(buffer) {
    if (!crcTable) {
        crcTable = Array.from({ length: 256 }, (_, index) => {
            let value = index
            for (let bit = 0; bit < 8; bit += 1) {
                value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
            }
            return value >>> 0
        })
    }
    let checksum = 0xffffffff
    for (const byte of buffer) checksum = crcTable[(checksum ^ byte) & 0xff] ^ (checksum >>> 8)
    return (checksum ^ 0xffffffff) >>> 0
}

function buildSignals(profile, version) {
    const now = Date.now()
    const elapsed = crypto.randomInt(100, 301)
    const start = now - elapsed
    const gpu = randomChoice([
        ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
        ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
        ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
        ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ])
    return {
        version,
        navigator: {
            userAgent: profile.userAgent,
            appCodeName: 'Mozilla', appName: 'Netscape',
            appVersion: profile.userAgent.replace('Mozilla/', ''),
            language: 'en-US', languages: ['en-US', 'en'], platform: 'Win32',
            product: 'Gecko', productSub: '20030107', vendor: 'Google Inc.', vendorSub: '',
            hardwareConcurrency: randomChoice([4, 8, 12, 16]), maxTouchPoints: 0,
            cookieEnabled: true, onLine: true, deviceMemory: randomChoice([4, 8, 8, 16]),
            pdfViewerEnabled: true, webdriver: false,
        },
        screen: {
            width: profile.screenWidth, height: profile.screenHeight,
            availWidth: profile.screenWidth, availHeight: profile.screenHeight - 40,
            colorDepth: 24, pixelDepth: 24,
        },
        window: {
            innerWidth: profile.screenWidth, innerHeight: profile.screenHeight - 117,
            outerWidth: profile.screenWidth, outerHeight: profile.screenHeight,
            devicePixelRatio: randomChoice([1, 1.25, 1.5]),
        },
        tz: { offset: -300, timezone: 'America/New_York' },
        time: { start, elapsed },
        canvas: { hash: crypto.randomBytes(32).toString('hex') },
        gpu: {
            vendor: gpu[0], renderer: gpu[1], extensions: crypto.randomInt(30, 41),
            viewportWidth: profile.screenWidth, viewportHeight: profile.screenHeight - 117,
        },
        math: {
            acos: 1.4473588658278522, acosh: 709.889355822726,
            asin: 0.12343746096704435, asinh: 0.881373587019543,
            atan: 0.4636476090008061, atanh: 0.5493061443340549,
            cos: -0.4161468365471424, cosh: 1.5430806348152437,
            exp: 2.718281828459045, expm1: 1.718281828459045,
            log: 0.6931471805599453, sin: 0.8414709848078965,
            sinh: 1.1752011936438014, sqrt: 1.4142135623730951,
            tan: -1.5574077246549023, tanh: 0.7615941559557649,
        },
        fonts: {
            count: randomChoice([42, 48, 55, 63]),
            hash: crypto.createHash('sha256').update(`fonts_${profile.screenWidth}_${crypto.randomBytes(4).toString('hex')}`).digest('hex'),
        },
        plugins: {
            count: 5,
            hash: crypto.createHash('sha256').update('PDF Viewer,Chrome PDF Viewer,Chromium PDF Viewer,Microsoft Edge PDF Viewer,WebKit built-in PDF').digest('hex'),
        },
        perf: { navigationStart: start - crypto.randomInt(500, 2501) },
        stealth: {
            webdriver: false, phantom: false, nightmare: false, selenium: false,
            domAutomation: false, chromiumBrowser: true, languageInconsist: false,
            platformInconsist: false, permissions: true,
        },
        batt: {
            charging: true, chargingTime: 0, dischargingTime: null,
            level: randomChoice([0.85, 0.9, 0.95, 1]),
        },
        amazonUseragent: profile.userAgent,
        client: 'Browser', tVersion: version,
        id: crypto.randomBytes(16).toString('hex'), errors: [],
    }
}

function encodeSignals(signals, config) {
    const json = JSON.stringify(signals)
    const checksum = crc32(Buffer.from(json)).toString(16)
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(config.key, 'hex'), nonce)
    const ciphertext = Buffer.concat([cipher.update(`${checksum}#${json}`), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
        checksum,
        signals: [{
            name: config.identifier,
            value: {
                Present: `${nonce.toString('base64')}::${tag.toString('hex')}::${ciphertext.toString('hex')}`,
            },
        }],
    }
}

function hasLeadingZeroBits(buffer, count) {
    for (let index = 0; index < count; index += 1) {
        const byteIndex = Math.floor(index / 8)
        if (byteIndex >= buffer.length) return false
        if (buffer[byteIndex] & (1 << (7 - (index % 8)))) return false
    }
    return true
}

function innerChallengeType(input) {
    try {
        return JSON.parse(Buffer.from(input, 'base64').toString('utf8')).challenge_type || 'unknown'
    } catch (_error) {
        return 'unknown'
    }
}

function solveNetworkBandwidth(difficulty) {
    const sizes = new Map([[1, 1024], [2, 10 * 1024], [3, 100 * 1024], [4, 1024 * 1024], [5, 10 * 1024 * 1024]])
    const size = sizes.get(difficulty)
    if (!size) throw new Error('Unsupported AWS WAF bandwidth difficulty')
    return Buffer.alloc(size).toString('base64')
}

function solveSha2Hashcash(input, checksum, difficulty) {
    if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 24) {
        throw new Error('Unsafe AWS WAF SHA2 difficulty')
    }
    for (let nonce = 0; ; nonce += 1) {
        const digest = crypto.createHash('sha256').update(`${input}${checksum}${nonce}`).digest()
        if (hasLeadingZeroBits(digest, difficulty)) return String(nonce)
    }
}

function solveScryptHashcash(input, checksum, difficulty, memory) {
    if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 20
        || !Number.isInteger(memory) || memory < 2 || memory > MAX_SCRYPT_N
        || (memory & (memory - 1)) !== 0) {
        throw new Error('Unsafe AWS WAF scrypt parameters')
    }
    const salt = Buffer.from(checksum)
    for (let nonce = 0; ; nonce += 1) {
        const digest = crypto.scryptSync(
            `${input}${checksum}${nonce}`,
            salt,
            16,
            { N: memory, r: SCRYPT_R, p: 1, maxmem: SCRYPT_NATIVE_BUDGET_BYTES },
        )
        if (hasLeadingZeroBits(digest, difficulty)) return String(nonce)
    }
}

function solveChallenge(inputs, checksum) {
    const innerType = innerChallengeType(inputs.challenge.input)
    if (innerType === 'NetworkBandwidth') return solveNetworkBandwidth(inputs.difficulty)
    if (inputs.challengeType.startsWith('h72f957df')) {
        return solveScryptHashcash(
            inputs.challenge.input, checksum, inputs.difficulty, inputs.memory,
        )
    }
    if (inputs.challengeType.startsWith('h7b0c470f')) {
        return solveSha2Hashcash(inputs.challenge.input, checksum, inputs.difficulty)
    }
    if (inputs.difficulty >= 1 && inputs.difficulty <= 5) {
        return solveNetworkBandwidth(inputs.difficulty)
    }
    return solveScryptHashcash(
        inputs.challenge.input, checksum, inputs.difficulty, inputs.memory,
    )
}

function challengeTypeName(config, hash) {
    if (config.typeNames[hash]) return config.typeNames[hash]
    if (hash.startsWith('h72f957df') || hash.startsWith('h7b0c470f')) return 'verify'
    return 'mp_verify'
}

function multipartBody(solution, payload) {
    const boundary = `----WebKitFormBoundary${crypto.randomBytes(8).toString('hex')}`
    const body = `--${boundary}\r\n`
        + 'Content-Disposition: form-data; name="solution_data"\r\n\r\n'
        + `${solution}\r\n--${boundary}\r\n`
        + 'Content-Disposition: form-data; name="solution_metadata"\r\n\r\n'
        + `${JSON.stringify({ ...payload, solution: null })}\r\n`
        + `--${boundary}--\r\n`
    return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

function challengeHeaders(profile, targetUrl) {
    const origin = new URL(targetUrl).origin
    return {
        'user-agent': profile.userAgent,
        accept: '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        origin,
        referer: `${origin}/`,
        'sec-ch-ua': `"Chromium";v="${profile.chromeMajor}", "Google Chrome";v="${profile.chromeMajor}", "Not-A.Brand";v="8"`,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
    }
}

async function solveAwsWaf(url) {
    const requestedTarget = new URL(url)
    if (!['http:', 'https:'].includes(requestedTarget.protocol)) {
        throw new Error('Invalid target URL')
    }
    const profile = browserProfile()
    const jar = createCookieJar()
    const targetResponse = await requestText(url, {
        headers: browserHeaders(profile), jar,
    })
    const target = new URL(targetResponse.url)
    const scriptUrl = extractChallengeScriptUrl(targetResponse.body)
    if (!scriptUrl) throw new Error('Target did not return an AWS WAF challenge')
    assertAwsWafUrl(scriptUrl)
    const scriptResponse = await requestText(scriptUrl, {
        headers: {
            'user-agent': profile.userAgent,
            accept: '*/*',
            'accept-encoding': 'gzip, deflate, br',
            'accept-language': 'en-US,en;q=0.9',
            referer: `${target.origin}/`,
            'sec-fetch-dest': 'script',
            'sec-fetch-mode': 'no-cors',
            'sec-fetch-site': 'cross-site',
        },
        jar,
        timeoutMs: 30000,
    })
    if (scriptResponse.status !== 200) throw new Error('AWS WAF challenge script request failed')
    const challengeBaseUrl = new URL('.', assertAwsWafUrl(scriptResponse.url)).href

    const config = extractConfig(scriptResponse.body)
    let pageProperties = null
    let inputs
    if (scriptResponse.body.includes('/inputs?client=browser')) {
        pageProperties = extractPageProperties(targetResponse.body)
        const inputResponse = await requestText(new URL('inputs?client=browser', challengeBaseUrl).href, {
            headers: challengeHeaders(profile, target.href),
            jar,
        })
        if (inputResponse.status !== 200) throw new Error('AWS WAF challenge input request failed')
        inputs = normalizeChallengeInputs(inputResponse.body)
    } else {
        inputs = extractChallengeInputs(scriptResponse.body)
    }
    for (let round = 0; round < MAX_CHALLENGE_ROUNDS; round += 1) {
        const previousMemory = inputs.memory
        const startedAt = Date.now()
        const { signals, checksum } = encodeSignals(
            buildSignals(profile, config.signalVersion),
            config,
        )
        const solveStartedAt = Date.now()
        const solution = solveChallenge(inputs, checksum)
        const solveDurationMs = Date.now() - solveStartedAt
        const payload = {
            challenge: inputs.challenge,
            solution,
            signals,
            checksum,
            client: 'Browser',
            domain: target.host,
            metrics: [
                { name: 'ExistingTokenFound', value: 0, unit: 'Count' },
                { name: 'SignalAcquisitionTime', value: solveStartedAt - startedAt, unit: 'Milliseconds' },
                { name: 'ChallengeExecutionTime', value: solveDurationMs, unit: 'Milliseconds' },
                { name: 'CookieFetchLatency', value: 0, unit: 'Milliseconds' },
                { name: 'TotalTime', value: Date.now() - startedAt, unit: 'Milliseconds' },
            ],
            goku_props: pageProperties,
        }
        const typeName = challengeTypeName(config, inputs.challengeType)
        let body
        let contentType
        if (typeName === 'verify') {
            body = JSON.stringify(payload)
            contentType = 'application/json'
        } else {
            ({ body, contentType } = multipartBody(solution, payload))
        }
        const response = await requestText(new URL(typeName, challengeBaseUrl).href, {
            method: 'POST',
            headers: { ...challengeHeaders(profile, target.href), 'content-type': contentType },
            body,
            jar,
            timeoutMs: 30000,
        })
        if (response.status !== 200) throw new Error('AWS WAF solution was rejected')
        let responsePayload
        try {
            responsePayload = JSON.parse(response.body)
        } catch (_error) {
            throw new Error('AWS WAF returned an invalid solution response')
        }
        const token = responsePayload.token || responsePayload.response?.token
        if (typeof token === 'string' && token.length > 0) {
            return {
                cookies: [{
                    name: 'aws-waf-token', value: token, domain: target.hostname,
                    path: '/', secure: target.protocol === 'https:', httpOnly: false,
                }],
                headers: {
                    'user-agent': profile.userAgent,
                    'accept-language': 'en-US,en;q=0.9',
                },
            }
        }
        const nextInputs = responsePayload.response?.inputs || responsePayload.inputs
        if (!nextInputs) throw new Error('AWS WAF response contained no token')
        inputs = normalizeChallengeInputs(nextInputs, previousMemory)
    }
    throw new Error('AWS WAF challenge exceeded the retry limit')
}

async function readInput(stream) {
    const chunks = []
    let size = 0
    for await (const chunk of stream) {
        size += chunk.length
        if (size > 64 * 1024) throw new Error('Solver input exceeded the size limit')
        chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function main() {
    try {
        const input = await readInput(process.stdin)
        if (input.proxy) throw new Error('VM engine does not support proxy yet')
        const result = await solveAwsWaf(input.url)
        process.stdout.write(JSON.stringify({ ok: true, result }))
    } catch (error) {
        process.stdout.write(JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : 'AWS WAF VM solver failed',
        }))
        process.exitCode = 1
    }
}

if (require.main === module) void main()

module.exports = {
    createCookieJar,
    crc32,
    encodeSignals,
    extractChallengeInputs,
    extractChallengeScriptUrl,
    readBoundedBody,
    requestText,
    solveScryptHashcash,
    solveAwsWaf,
}
