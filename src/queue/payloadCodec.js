const crypto = require('node:crypto')
const { promisify } = require('node:util')
const zlib = require('node:zlib')

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

const VERSION = 1
const CIPHER = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16

function createPayloadCodec({ key, maxResultBytes }) {
    if (!Buffer.isBuffer(key) || key.length !== 32) {
        throw new TypeError('Payload encryption key must be a 32-byte Buffer')
    }
    if (!Number.isInteger(maxResultBytes) || maxResultBytes < 1) {
        throw new TypeError('maxResultBytes must be a positive integer')
    }

    const encryptionKey = Buffer.from(key)

    async function encodePayload(payload) {
        const serialized = serialize(payload)
        return encrypt(serialized, 'none', serialized.length)
    }

    async function decodePayload(envelope) {
        validateEnvelope(envelope, 'none')
        const serialized = decrypt(envelope)
        assertOriginalSize(serialized, envelope.originalBytes)
        return deserialize(serialized)
    }

    async function encodeResult(result) {
        const serialized = serialize(result)
        if (serialized.length > maxResultBytes) {
            throw resultTooLargeError(serialized.length, maxResultBytes)
        }

        const compressed = await gzip(serialized)
        return encrypt(compressed, 'gzip', serialized.length)
    }

    async function decodeResult(envelope) {
        validateEnvelope(envelope, 'gzip')
        if (envelope.originalBytes > maxResultBytes) {
            throw resultTooLargeError(envelope.originalBytes, maxResultBytes)
        }

        const compressed = decrypt(envelope)
        let serialized
        try {
            serialized = await gunzip(compressed, { maxOutputLength: maxResultBytes })
        } catch (error) {
            if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
                throw resultTooLargeError(undefined, maxResultBytes, error)
            }
            throw error
        }
        assertOriginalSize(serialized, envelope.originalBytes)
        return deserialize(serialized)
    }

    function encrypt(plaintext, compression, originalBytes) {
        const metadata = { version: VERSION, cipher: CIPHER, compression, originalBytes }
        const iv = crypto.randomBytes(IV_BYTES)
        const cipher = crypto.createCipheriv(CIPHER, encryptionKey, iv, { authTagLength: TAG_BYTES })
        cipher.setAAD(authenticatedMetadata(metadata))
        const data = Buffer.concat([cipher.update(plaintext), cipher.final()])

        return {
            ...metadata,
            iv: iv.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            data: data.toString('base64'),
        }
    }

    function decrypt(envelope) {
        const iv = decodeBase64(envelope.iv, 'iv', IV_BYTES)
        const tag = decodeBase64(envelope.tag, 'tag', TAG_BYTES)
        const data = decodeBase64(envelope.data, 'data')
        const decipher = crypto.createDecipheriv(CIPHER, encryptionKey, iv, { authTagLength: TAG_BYTES })
        decipher.setAAD(authenticatedMetadata(envelope))
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(data), decipher.final()])
    }

    return { encodePayload, decodePayload, encodeResult, decodeResult }
}

function serialize(value) {
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('Value must be JSON serializable')
    return Buffer.from(json, 'utf8')
}

function deserialize(value) {
    return JSON.parse(value.toString('utf8'))
}

function authenticatedMetadata({ version, cipher, compression, originalBytes }) {
    return Buffer.from(JSON.stringify({ version, cipher, compression, originalBytes }), 'utf8')
}

function validateEnvelope(envelope, expectedCompression) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        throw new TypeError('Encrypted envelope must be an object')
    }
    if (envelope.version !== VERSION) {
        throw new Error(`Unexpected envelope version: ${envelope.version}`)
    }
    if (envelope.cipher !== CIPHER) {
        throw new Error(`Unexpected envelope cipher: ${envelope.cipher}`)
    }
    if (envelope.compression !== expectedCompression) {
        throw new Error(`Unexpected envelope compression: ${envelope.compression}`)
    }
    if (!Number.isSafeInteger(envelope.originalBytes) || envelope.originalBytes < 0) {
        throw new TypeError('Envelope originalBytes must be a non-negative safe integer')
    }
}

function decodeBase64(value, field, expectedBytes) {
    if (typeof value !== 'string') throw new TypeError(`Envelope ${field} must be Base64 text`)
    const decoded = Buffer.from(value, 'base64')
    if (decoded.toString('base64') !== value || (expectedBytes !== undefined && decoded.length !== expectedBytes)) {
        throw new TypeError(`Envelope ${field} is invalid`)
    }
    return decoded
}

function assertOriginalSize(serialized, expectedBytes) {
    if (serialized.length !== expectedBytes) {
        throw new Error('Envelope originalBytes does not match decoded data')
    }
}

function resultTooLargeError(actualBytes, maxResultBytes, cause) {
    const message = actualBytes === undefined
        ? `Result exceeds maximum of ${maxResultBytes} bytes`
        : `Result is ${actualBytes} bytes; maximum is ${maxResultBytes} bytes`
    const error = new Error(message, cause === undefined ? undefined : { cause })
    error.code = 'RESULT_TOO_LARGE'
    error.retryable = false
    return error
}

module.exports = { createPayloadCodec }
