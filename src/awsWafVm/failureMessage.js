// Only service-authored reasons may cross the child-process/API boundary.
// Arbitrary exceptions can contain response bodies, cookies, or private URLs.
const PUBLIC_REASONS = new Set([
    'Could not find AWS WAF string array',
    'Could not find AWS WAF decoder',
    'Could not isolate AWS WAF decoder functions',
    'AWS WAF challenge script is empty',
    'AWS WAF AES key was not found',
    'AWS WAF signal identifier was not found',
    'AWS WAF response exceeded the size limit',
    'Only HTTP(S) URLs are supported',
    'Challenge script did not use an AWS WAF host',
    'AWS WAF challenge inputs were incomplete',
    'AWS WAF challenge input request failed',
    'Unsupported AWS WAF bandwidth difficulty',
    'Unsafe AWS WAF SHA2 difficulty',
    'Unsafe AWS WAF scrypt parameters',
    'Invalid target URL',
    'Target did not return an AWS WAF challenge',
    'AWS WAF challenge script request failed',
    'AWS WAF solution was rejected',
    'AWS WAF returned an invalid solution response',
    'AWS WAF response contained no token',
    'AWS WAF challenge exceeded the retry limit',
    'Solver input exceeded the size limit',
    'Solver output exceeded the size limit',
    'fetch failed',
    'This operation was aborted',
])

function failureMessage(reason) {
    return PUBLIC_REASONS.has(reason) ? reason : 'AWS WAF VM solver failed'
}

module.exports = { failureMessage }
