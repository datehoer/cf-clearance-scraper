function redisUnavailableError() {
    const error = new Error('REDIS_UNAVAILABLE')
    error.code = 'REDIS_UNAVAILABLE'
    error.statusCode = 503
    error.retryable = true
    return error
}

function createResultStore({ redis, codec, prefix, ttlSeconds, metrics }) {
    function resultKey(jobId) {
        return `${prefix}:result:${jobId}`
    }

    async function put(jobId, result) {
        const key = resultKey(jobId)
        const envelope = await codec.encodeResult(result)
        const serializedEnvelope = JSON.stringify(envelope)
        try {
            await redis.set(key, serializedEnvelope, 'EX', ttlSeconds)
        } catch (_error) {
            throw redisUnavailableError()
        }
        try {
            metrics?.observeResultBytes?.(envelope.originalBytes)
        } catch (_error) {
            // Metrics must not change successful persistence behavior.
        }
        return { resultKey: key }
    }

    async function take(jobId) {
        const encoded = await redis.getdel(resultKey(jobId))
        if (encoded === null) return null
        return codec.decodeResult(JSON.parse(encoded))
    }

    async function remove(jobId) {
        await redis.del(resultKey(jobId))
    }

    return { put, take, remove }
}

module.exports = { createResultStore }
