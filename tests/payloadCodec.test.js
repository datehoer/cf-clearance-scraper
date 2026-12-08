const crypto = require('node:crypto')
const zlib = require('node:zlib')
const { createPayloadCodec } = require('../src/queue/payloadCodec')

const key = Buffer.alloc(32, 9)
const codec = createPayloadCodec({ key, maxResultBytes: 4096 })

function encryptResultEnvelope(compressed, originalBytes) {
    const metadata = {
        version: 1,
        cipher: 'aes-256-gcm',
        compression: 'gzip',
        originalBytes,
    }
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv(metadata.cipher, key, iv, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(JSON.stringify(metadata), 'utf8'))
    const data = Buffer.concat([cipher.update(compressed), cipher.final()])

    return {
        ...metadata,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
    }
}

test('hides and restores sensitive payload fields', async () => {
    const encoded = await codec.encodePayload({ proxy: { password: 'secret' } })
    expect(JSON.stringify(encoded)).not.toContain('secret')
    await expect(codec.decodePayload(encoded)).resolves.toEqual({ proxy: { password: 'secret' } })
})

test('uses the required authenticated envelope metadata and a fresh IV', async () => {
    const payload = { mode: 'source' }
    const first = await codec.encodePayload(payload)
    const second = await codec.encodePayload(payload)

    expect(Object.keys(first).sort()).toEqual([
        'cipher', 'compression', 'data', 'iv', 'originalBytes', 'tag', 'version',
    ])
    expect(first).toMatchObject({
        version: 1,
        cipher: 'aes-256-gcm',
        compression: 'none',
        originalBytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
    })
    expect(Buffer.from(first.iv, 'base64')).toHaveLength(12)
    expect(Buffer.from(first.tag, 'base64')).toHaveLength(16)
    expect(first.iv).not.toBe(second.iv)
})

test('gzip-compresses and restores results', async () => {
    const result = { code: 200, source: 'x'.repeat(1000) }
    const encoded = await codec.encodeResult(result)
    expect(encoded.compression).toBe('gzip')
    await expect(codec.decodeResult(encoded)).resolves.toEqual(result)
})

test('rejects oversized uncompressed results', async () => {
    const small = createPayloadCodec({ key: Buffer.alloc(32, 9), maxResultBytes: 32 })
    await expect(small.encodeResult({ source: 'x'.repeat(100) }))
        .rejects.toMatchObject({ code: 'RESULT_TOO_LARGE', retryable: false })
})

test('bounds decompression even when authenticated size metadata is understated', async () => {
    const small = createPayloadCodec({ key, maxResultBytes: 64 })
    const serialized = Buffer.from(JSON.stringify({ source: 'x'.repeat(256) }), 'utf8')
    const encoded = encryptResultEnvelope(zlib.gzipSync(serialized), 32)

    await expect(small.decodeResult(encoded))
        .rejects.toMatchObject({
            message: 'Result exceeds maximum of 64 bytes',
            code: 'RESULT_TOO_LARGE',
            retryable: false,
            cause: { code: 'ERR_BUFFER_TOO_LARGE' },
        })
})

test('does not misclassify corrupt gzip as an oversized result', async () => {
    const encoded = encryptResultEnvelope(Buffer.from('not gzip', 'utf8'), 8)
    await expect(codec.decodeResult(encoded)).rejects.toMatchObject({ code: 'Z_DATA_ERROR' })
})

test('rejects tampered ciphertext', async () => {
    const encoded = await codec.encodePayload({ mode: 'source' })
    encoded.tag = Buffer.alloc(16).toString('base64')
    await expect(codec.decodePayload(encoded)).rejects.toThrow()
})

test('rejects a result envelope passed to the payload decoder', async () => {
    const encoded = await codec.encodeResult({ code: 200 })
    await expect(codec.decodePayload(encoded)).rejects.toThrow('Unexpected envelope compression')
})

test('rejects a payload envelope passed to the result decoder', async () => {
    const encoded = await codec.encodePayload({ mode: 'source' })
    await expect(codec.decodeResult(encoded)).rejects.toThrow('Unexpected envelope compression')
})
