const crypto = require('node:crypto')

const { extractConfig } = require('../src/awsWafVm/extractConfig')
const {
    crc32,
    createCookieJar,
    encodeSignals,
    extractChallengeInputs,
    extractChallengeScriptUrl,
    readBoundedBody,
    requestText,
    solveAwsWaf,
    solveScryptHashcash,
} = require('../src/awsWafVm/worker')

test('rejects Set-Cookie domains unrelated to the response host', () => {
    const jar = createCookieJar()
    jar.store('https://target.example/path', {
        getSetCookie: () => [
            'injected=value; Domain=awswaf.com; Path=/',
            'valid=value; Domain=.target.example; Path=/',
            'host-only=value; Path=/',
        ],
    })

    expect(jar.header('https://awswaf.com/challenge')).toBe('')
    expect(jar.header('https://sub.target.example/challenge')).toBe('valid=value')
    expect(jar.header('https://target.example/challenge'))
        .toBe('valid=value; host-only=value')
})

test('rejects public-suffix Domain attributes', () => {
    const jar = createCookieJar()
    jar.store('https://evil.com/path', {
        getSetCookie: () => ['injected=value; Domain=com; Path=/'],
    })

    expect(jar.header('https://token.awswaf.com/challenge')).toBe('')
})

test('extracts an HTTPS AWS WAF challenge script URL', () => {
    const url = 'https://abc.us-east-1.token.awswaf.com/key/version/challenge.js'
    expect(extractChallengeScriptUrl(`<script src="${url}"></script>`)).toBe(url)
})

test.each(['a0', 'a2', 'a12'])('extracts the %s decoder without executing the full challenge', prefix => {
    const key = 'a'.repeat(64)
    const script = `
        function ${prefix}_0xabc(){var _0x123=['${key}','SignalName','Present','2.4.0'];return _0x123;}
        function ${prefix}_0xdef(_0x111,_0x222){return ${prefix}_0xabc()[_0x111];}
        holder['identifier']=${prefix}_0xdef(0x1);
        const challenge='h7b0c470f${'b'.repeat(60)}';
        throw new Error('the full challenge must never execute');
    `

    expect(extractConfig(script)).toMatchObject({
        key,
        identifier: 'SignalName',
        signalVersion: '2.4.0',
    })
})

test.each(['inside', 'outside'])('isolates a rotation with %s invocation parentheses', placement => {
    const key = 'a'.repeat(64)
    const rotation = 'function(array,count){const values=array(); values.push(values.shift());}'
    const call = placement === 'inside'
        ? `(${rotation}(a0_0xabc,0x1));`
        : `(${rotation})(a0_0xabc,0x1);`
    const script = `
        (function(left,right){throw new Error('unrelated push shift code');})(otherArray,0x1);
        (function(left,right){throw new Error('unrelated exact-array invocation');})(a0_0xabc,0x0);
        function a0_0xabc(){var _0x123=['padding','${key}','SignalName','2.4.0'];a0_0xabc=function(){return _0x123;};return a0_0xabc();}
        function a0_0xdef(_0x111,_0x222){return a0_0xabc()[_0x111];}
        ${call}
        holder['identifier']=a0_0xdef(0x1);
    `
    expect(extractConfig(script)).toMatchObject({ key, identifier: 'SignalName' })
})

test.each(["'identifier'", '"identifier"'])('extracts the current object-literal %s signal identifier', property => {
    const key = 'a'.repeat(64)
    const script = `
        function a0_0xabc(){var _0x123=['${key}','CurrentSignal','2.4.0'];return _0x123;}
        function a0_0xdef(_0x111,_0x222){return a0_0xabc()[_0x111];}
        function provide(){var _0xalias=a0_0xdef, result={${property}:_0xalias(0x1)};return result;}
    `
    expect(extractConfig(script)).toMatchObject({ key, identifier: 'CurrentSignal' })
})

test('ignores an identifier decoded by an unrelated function', () => {
    const key = 'a'.repeat(64)
    const script = `
        function a0_0xabc(){var _0x123=['${key}','CurrentSignal','WrongSignal'];return _0x123;}
        function a0_0xdef(_0x111,_0x222){return a0_0xabc()[_0x111];}
        const unrelated = {'identifier': otherDecoder(0x2)};
        const provider = {'identifier': a0_0xdef(0x1)};
    `
    expect(extractConfig(script).identifier).toBe('CurrentSignal')
})

test('extracts challenge input, HMAC, region, and PoW parameters', () => {
    const input = Buffer.from(JSON.stringify({
        region: 'us-east-1',
        challenge_type: 'NetworkBandwidth',
        padding: 'x'.repeat(80),
    })).toString('base64')
    const hash = `ha9faaffd${'c'.repeat(60)}`
    const script = `parseInt('3');parseInt('0');'${hash}';'${input}';['hmac']='abcDEF0123+/=';`

    expect(extractChallengeInputs(script)).toEqual({
        challenge: { input, hmac: 'abcDEF0123+/=', region: 'us-east-1' },
        challengeType: hash,
        difficulty: 3,
        memory: 0,
    })
})

test('encodes signals with CRC32 and AES-256-GCM in the AWS wire format', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    const config = { key: '11'.repeat(32), identifier: 'SignalName' }
    const signalObject = { version: '2.4.0', id: 'test' }
    const encoded = encodeSignals(signalObject, config)
    const [nonceBase64, tagHex, ciphertextHex] = encoded.signals[0].value.Present.split('::')
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm', Buffer.from(config.key, 'hex'), Buffer.from(nonceBase64, 'base64'),
    )
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
    const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertextHex, 'hex')),
        decipher.final(),
    ]).toString('utf8')

    expect(encoded.signals[0].name).toBe('SignalName')
    expect(plaintext).toBe(`${encoded.checksum}#${JSON.stringify(signalObject)}`)
})

test('cancels a streamed response as soon as it exceeds the body limit', async () => {
    const chunk = new Uint8Array(4 * 1024 * 1024)
    const read = jest.fn()
        .mockResolvedValueOnce({ done: false, value: chunk })
        .mockResolvedValueOnce({ done: false, value: chunk })
        .mockResolvedValueOnce({ done: false, value: new Uint8Array(1) })
    const cancel = jest.fn().mockResolvedValue(undefined)
    const releaseLock = jest.fn()
    const response = {
        headers: { get: jest.fn().mockReturnValue(null) },
        body: { getReader: () => ({ read, cancel, releaseLock }) },
        arrayBuffer: jest.fn(),
    }

    await expect(readBoundedBody(response)).rejects
        .toThrow('AWS WAF response exceeded the size limit')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(response.arrayBuffer).not.toHaveBeenCalled()
})

test('keeps the request timeout active while streaming the response body', async () => {
    jest.useFakeTimers()
    const originalFetch = global.fetch
    let releaseLock
    global.fetch = jest.fn(async (_url, { signal }) => ({
        status: 200,
        headers: { get: jest.fn().mockReturnValue(null) },
        body: {
            getReader() {
                releaseLock = jest.fn()
                return {
                    read: () => new Promise((_resolve, reject) => {
                        signal.addEventListener('abort', () => {
                            reject(new Error('body aborted'))
                        }, { once: true })
                    }),
                    cancel: jest.fn(),
                    releaseLock,
                }
            },
        },
    }))

    try {
        const response = requestText('https://example.com', { timeoutMs: 25 })
        const assertion = expect(response).rejects.toThrow('body aborted')
        await jest.advanceTimersByTimeAsync(25)
        await assertion
        expect(releaseLock).toHaveBeenCalledTimes(1)
    } finally {
        global.fetch = originalFetch
        jest.useRealTimers()
    }
})

test('rejects scrypt parameters above the native-memory budget', () => {
    expect(() => solveScryptHashcash('input', 'checksum', 0, 262144))
        .toThrow('Unsafe AWS WAF scrypt parameters')
})

function mockWafFlow({ inlineInputs = false, inputs, inputStatus = 200, verifyResponses, pageProperties } = {}) {
    const target = 'https://jobs.example/JobDetail/42'
    const base = 'https://abc.sdk.awswaf.com/key/version/'
    const hash = `ha9faaffd${'c'.repeat(60)}`
    const input = Buffer.from(JSON.stringify({
        region: 'us-east-1', challenge_type: 'NetworkBandwidth', padding: 'x'.repeat(80),
    })).toString('base64')
    const properties = pageProperties === undefined
        ? { key: 'page-key', iv: 'page-iv', context: 'page-context' } : pageProperties
    const script = `
        function a0_0xabc(){var _0x123=['${'a'.repeat(64)}','SignalName','2.4.0'];return _0x123;}
        function a0_0xdef(_0x111,_0x222){return a0_0xabc()[_0x111];}
        holder['identifier']=a0_0xdef(0x1);
        const type='${hash}';
        ${inlineInputs
        ? `parseInt('1');parseInt('0');'${input}';['hmac']='aW5saW5lLWhtYWM=';`
        : "const route='/inputs?client=browser';"}
    `
    const html = `<script src="${base}challenge.js"></script>`
        + (inlineInputs ? '' : `<script>window.gokuProps = ${JSON.stringify(properties)};</script>`)
    const challengeInputs = inputs === undefined
        ? { challenge: { input, region: 'us-east-1' }, challenge_type: hash, difficulty: 1 }
        : inputs
    const replies = [...(verifyResponses || [{ token: 'test-token' }])]
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
        if (url === target) return new Response(html, { status: 202 })
        if (url === `${base}challenge.js`) return new Response(script)
        if (url === `${base}inputs?client=browser`) {
            return new Response(typeof challengeInputs === 'string'
                ? challengeInputs : JSON.stringify(challengeInputs), { status: inputStatus })
        }
        if (url === `${base}mp_verify`) {
            expect(options.method).toBe('POST')
            return new Response(JSON.stringify(replies.shift()))
        }
        throw new Error('Unexpected mocked request')
    })
    return { target, base, properties, input, hash, fetchMock }
}

test('loads SDK inputs without HMAC and sends the page properties to verification', async () => {
    const flow = mockWafFlow()
    try {
        await expect(solveAwsWaf(flow.target)).resolves.toMatchObject({
            cookies: [{ name: 'aws-waf-token', value: 'test-token', domain: 'jobs.example' }],
        })
        const inputRequest = flow.fetchMock.mock.calls.find(([url]) => url.endsWith('inputs?client=browser'))
        expect(inputRequest[1]).toMatchObject({ method: 'GET', headers: { origin: 'https://jobs.example' } })
        const verification = flow.fetchMock.mock.calls.find(([url]) => url.endsWith('/mp_verify'))
        expect(verification[1].body).toContain(JSON.stringify(flow.properties))
        expect(verification[1].body).toContain(flow.input)
        expect(flow.fetchMock).toHaveBeenCalledTimes(4)
    } finally { flow.fetchMock.mockRestore() }
})

test('keeps the inline-input path without requesting the SDK inputs endpoint', async () => {
    const flow = mockWafFlow({ inlineInputs: true })
    try {
        await expect(solveAwsWaf(flow.target)).resolves.toMatchObject({
            cookies: [{ name: 'aws-waf-token', value: 'test-token' }],
        })
        expect(flow.fetchMock.mock.calls.some(([url]) => url.includes('/inputs?'))).toBe(false)
    } finally { flow.fetchMock.mockRestore() }
})

test.each(['legacy.getProperties()', "{key: 'legacy'}"])(
    'preserves inline-input challenges with unrelated gokuProps: %s', async assignment => {
        const flow = mockWafFlow({ inlineInputs: true })
        const implementation = flow.fetchMock.getMockImplementation()
        flow.fetchMock.mockImplementation(async (url, options) => {
            const response = await implementation(url, options)
            if (url !== flow.target) return response
            return new Response(`${await response.text()}<script>window.gokuProps = ${assignment};</script>`, {
                status: 202,
            })
        })
        try {
            await expect(solveAwsWaf(flow.target)).resolves.toMatchObject({
                cookies: [{ name: 'aws-waf-token', value: 'test-token' }],
            })
            expect(flow.fetchMock.mock.calls.some(([url]) => url.includes('/inputs?'))).toBe(false)
        } finally { flow.fetchMock.mockRestore() }
    },
)

test.each([
    ['invalid JSON', 'not-json'],
    ['missing input', { challenge: { region: 'us-east-1' }, challenge_type: 'ha9faaffd' }],
    ['invalid difficulty', { challenge: { input: 'input', region: 'us-east-1' }, challenge_type: 'ha9faaffd', difficulty: 'bad' }],
])('rejects SDK %s before posting any verification', async (_name, inputs) => {
    const flow = mockWafFlow({ inputs })
    try {
        await expect(solveAwsWaf(flow.target)).rejects.toThrow('AWS WAF challenge inputs were incomplete')
        expect(flow.fetchMock.mock.calls.some(([url]) => url.endsWith('/mp_verify'))).toBe(false)
        expect(flow.fetchMock.mock.calls.some(([url]) => url.includes('/inputs?'))).toBe(true)
    } finally { flow.fetchMock.mockRestore() }
})

test('reports a failed SDK inputs request without disclosing its response', async () => {
    const flow = mockWafFlow({ inputStatus: 503, inputs: 'private-response' })
    try {
        await expect(solveAwsWaf(flow.target)).rejects.toThrow('AWS WAF challenge input request failed')
        expect(flow.fetchMock.mock.calls.some(([url]) => url.endsWith('/mp_verify'))).toBe(false)
    } finally { flow.fetchMock.mockRestore() }
})

test.each([
    ['missing context', { key: 'page-key', iv: 'page-iv' }],
    ['non-object properties', 'invalid-properties'],
])('rejects %s before requesting SDK inputs', async (_name, pageProperties) => {
    const flow = mockWafFlow({ pageProperties })
    try {
        await expect(solveAwsWaf(flow.target)).rejects.toThrow('AWS WAF challenge inputs were incomplete')
        expect(flow.fetchMock.mock.calls.some(([url]) => url.includes('/inputs?'))).toBe(false)
    } finally { flow.fetchMock.mockRestore() }
})

test.each(['not-json', { challenge: {} }])('rejects invalid inputs returned by verification', async inputs => {
    const flow = mockWafFlow({ verifyResponses: [{ response: { inputs } }] })
    try {
        await expect(solveAwsWaf(flow.target)).rejects.toThrow('AWS WAF challenge inputs were incomplete')
        expect(flow.fetchMock.mock.calls.filter(([url]) => url.endsWith('/mp_verify'))).toHaveLength(1)
    } finally { flow.fetchMock.mockRestore() }
})

test('accepts updated challenge inputs and retains page properties across rounds', async () => {
    const input = Buffer.from(JSON.stringify({
        region: 'us-east-1', challenge_type: 'NetworkBandwidth', padding: 'x'.repeat(80),
    })).toString('base64')
    const flow = mockWafFlow({ verifyResponses: [
        { response: { inputs: JSON.stringify({
            challenge: { input, hmac: 'next-hmac', region: 'us-east-1' },
            challenge_type: `ha9faaffd${'c'.repeat(60)}`, difficulty: 1,
        }) } },
        { token: 'test-token' },
    ] })
    try {
        await expect(solveAwsWaf(flow.target)).resolves.toMatchObject({
            cookies: [{ name: 'aws-waf-token', value: 'test-token' }],
        })
        const verifications = flow.fetchMock.mock.calls.filter(([url]) => url.endsWith('/mp_verify'))
        expect(verifications).toHaveLength(2)
        for (const [, options] of verifications) expect(options.body).toContain(JSON.stringify(flow.properties))
        expect(verifications[1][1].body).toContain('next-hmac')
    } finally { flow.fetchMock.mockRestore() }
})

test.each([0, '0'])('retains prior scrypt memory when a later round sends %p', async memory => {
    const input = Buffer.from(JSON.stringify({
        region: 'us-east-1', challenge_type: 'Scrypt',
    })).toString('base64')
    const challenge = { input, region: 'us-east-1' }
    const challengeType = `ha9faaffd${'c'.repeat(60)}`
    const flow = mockWafFlow({
        inputs: { challenge, challenge_type: challengeType, difficulty: 0, memory: 16 },
        verifyResponses: [
            { response: { inputs: {
                challenge: { ...challenge, hmac: 'next-hmac' },
                challenge_type: challengeType, difficulty: 0, memory,
            } } },
            { token: 'test-token' },
        ],
    })
    const scrypt = jest.spyOn(crypto, 'scryptSync')
    try {
        await expect(solveAwsWaf(flow.target)).resolves.toMatchObject({
            cookies: [{ name: 'aws-waf-token', value: 'test-token' }],
        })
        expect(scrypt).toHaveBeenCalledTimes(2)
        for (const call of scrypt.mock.calls) expect(call[3].N).toBe(16)
    } finally {
        scrypt.mockRestore()
        flow.fetchMock.mockRestore()
    }
})
