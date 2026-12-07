function isValidRequestTimeout(value) {
    return Number.isSafeInteger(value) && value > 0
}

function limitRequestTimeout(configuredMs, requestedMs) {
    if (requestedMs === undefined) return configuredMs
    if (!isValidRequestTimeout(requestedMs)) {
        throw new TypeError('requestTimeoutMs must be a positive safe integer')
    }
    return Math.min(configuredMs, requestedMs)
}

module.exports = { isValidRequestTimeout, limitRequestTimeout }
