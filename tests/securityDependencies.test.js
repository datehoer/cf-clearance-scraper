const proxyaddr = require('proxy-addr')
const qs = require('qs')
const uri = require('fast-uri')
const request = require('supertest')

const { createApp } = require('../src/app')
const { loadConfig } = require('../src/config')
const { createLogger } = require('../src/module/logger')
const { createMetrics } = require('../src/module/metrics')

const notReady = () => Object.assign(new Error('Browser is not ready'), {
    code: 'BROWSER_NOT_READY',
    statusCode: 503,
    retryable: true,
})

function readinessStubs() {
    return {
        producer: {
            submit: async () => { throw notReady() },
        },
        health: {
            isStarted: () => false,
            isReady: () => false,
            isLive: () => true,
            snapshot: () => ({ live: true, started: false, ready: false }),
        },
    }
}

test('proxy trust cannot admit arbitrary IPv4 clients through a short mapped IPv6 subnet', () => {
    // GHSA-jqcg-44mw-7w3h: this subnet previously trusted every IPv4 address.
    const unsafeSubnet = proxyaddr.compile(['::ffff:10.0.0.0/8'])
    expect(unsafeSubnet('203.0.113.9', 0)).toBe(false)

    const explicitSubnet = proxyaddr.compile(['::ffff:10.0.0.0/104'])
    expect(explicitSubnet('10.2.3.4', 0)).toBe(true)
    expect(explicitSubnet('203.0.113.9', 0)).toBe(false)
})

test('bracketed comma arrays respect the configured array limit', () => {
    // GHSA-x5fp-wj9c-mxmx: a four-item input is sufficient to reproduce it.
    expect(() => qs.parse('a[]=1,2,3,4', {
        comma: true,
        arrayLimit: 3,
        throwOnLimitExceeded: true,
    })).toThrow(RangeError)
})

test('untrusted constructor.isBuffer data cannot crash query serialization', () => {
    // GHSA-4mjr-xmp4-gh2g: retain the adversarial object through parse/stringify.
    const parsed = qs.parse('a[constructor][isBuffer]=notCallable', {
        allowPrototypes: true,
    })
    expect(parsed.a.constructor.isBuffer).toBe('notCallable')
    expect(() => qs.stringify(parsed)).not.toThrow()
})

test('encoded hostname letters normalize consistently in scheme-relative references', () => {
    // GHSA-hrr3-gc8f-f4qj: DNS treats these hostnames as the same host.
    expect(uri.parse('//%41.com').host).toBe('a.com')
    expect(uri.equal('//%41.com', '//a.com')).toBe(true)
})

function testApp() {
    return createApp({
        config: loadConfig({
            NODE_ENV: 'test',
            ALLOW_UNAUTHENTICATED: 'false',
            CLIENT_KEY: 'security-regression-key',
            TRUST_PROXY_HOPS: '0',
        }),
        ...readinessStubs(),
        logger: createLogger({ writer: () => {} }),
        metrics: createMetrics(),
    })
}

test('an adversarial form is rejected while the service stays live', async () => {
    const app = testApp()
    await request(app)
        .post('/cf-clearance-scraper')
        .type('form')
        .send('mode=source&url=https%3A%2F%2Fexample.com&a[constructor][isBuffer]=notCallable')
        .expect(400)

    const response = await request(app).get('/livez').expect(200)
    expect(response.body.live).toBe(true)
})

test('ordinary form requests retain API authentication and readiness behavior', async () => {
    const app = testApp()
    const body = { mode: 'source', url: 'https://example.com' }
    await request(app)
        .post('/cf-clearance-scraper')
        .type('form')
        .send(body)
        .expect(401)

    await request(app)
        .post('/cf-clearance-scraper')
        .set('X-Client-Key', 'security-regression-key')
        .type('form')
        .send(body)
        .expect(503)
})
