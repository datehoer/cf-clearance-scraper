const { createLogger } = require('../src/module/logger')

test('retains safe widget callback and phase diagnostics', () => {
    const lines = []
    const logger = createLogger({ writer: line => lines.push(line) })
    logger.info({ event: 'token_execution_finished', stage: 'token_wait', scriptLoadMs: 123,
        tokenWaitMs: 456, turnstileErrors: 2, turnstileTimeouts: 1, turnstileErrorCode: '600010',
        challengeScriptResponses: 2, challengeScript407s: 1,
        token: 'secret', html: '<html>secret</html>' })
    expect(JSON.parse(lines[0])).toMatchObject({ scriptLoadMs: 123, tokenWaitMs: 456,
        turnstileErrors: 2, turnstileTimeouts: 1, turnstileErrorCode: '600010',
        challengeScriptResponses: 2, challengeScript407s: 1 })
    expect(lines[0]).not.toContain('secret')
    logger.info({ turnstileErrorCode: 'private-secret' })
    expect(JSON.parse(lines[1])).not.toHaveProperty('turnstileErrorCode')
    expect(lines[1]).not.toContain('secret')
})

test('retains numeric retry and memory diagnostics while omitting credentials', () => {
    const lines = []
    const logger = createLogger({ writer: line => lines.push(line) })
    logger.info({ event: 'worker_retry_budget', stage: 'after_failure', decision: 'rejected',
        remainingBudgetMs: 19000, requiredBudgetMs: 71000, deadlineAt: 150000,
        lastErrorCode: 'BROWSER_TIMEOUT', memoryUsedBytes: 1856937984, memoryLimitBytes: 2147483648,
        browserGeneration: 2, reason: 'container_memory', requestFailures: 1, challengeScriptStatus: 403,
        proxy: { password: 'secret' }, token: 'secret' })
    expect(JSON.parse(lines[0])).toMatchObject({ remainingBudgetMs: 19000, requiredBudgetMs: 71000,
        deadlineAt: 150000, stage: 'after_failure', decision: 'rejected', lastErrorCode: 'BROWSER_TIMEOUT',
        memoryUsedBytes: 1856937984, memoryLimitBytes: 2147483648, browserGeneration: 2,
        reason: 'container_memory', requestFailures: 1, challengeScriptStatus: 403 })
    expect(lines[0]).not.toContain('secret')
})

test('retains exact non-allowlisted widget codes while metrics group them as other', async () => {
    const { createRequestMetrics } = require('../src/module/requestMetrics')
    const lines = []
    const logger = createLogger({ writer: line => lines.push(line) })
    const diagnostics = { turnstileErrorCode: '123456', turnstileErrors: 1 }
    logger.info({ event: 'token_execution_finished', ...diagnostics })
    expect(JSON.parse(lines[0]).turnstileErrorCode).toBe('123456')
    const metrics = createRequestMetrics()
    metrics.observeTokenExecution({ ...diagnostics, mode: 'turnstile-min', attempt: 1, stage: 'token_wait' })
    expect(await metrics.render()).toContain('cf_clearance_scraper_token_widget_error_attempts_total{mode="turnstile-min",code="other"} 1')
    expect(await metrics.render()).not.toContain('123456')
})

test('logs source diagnostics with sanitized redirect origins and no page content', () => {
    const lines = []
    const logger = createLogger({ writer: line => lines.push(line) })
    logger.info({
        event: 'source_navigation_finished', url: 'https://a.test/private?token=secret',
        finalUrl: 'https://user:password@b.test/private/secret#token',
        statusCode: 403, challenge: 'cf-mitigated', challengeSeen: true,
        firstResponseMs: 10, navigationMs: 20, totalMs: 60000,
        navigationError: 'net::ERR_CONNECTION_RESET', source: '<html>secret</html>',
    })
    expect(JSON.parse(lines[0])).toMatchObject({
        urlHostname: 'a.test', finalUrlHostname: 'b.test', finalUrlOrigin: 'https://b.test',
        statusCode: 403, challengeSeen: true, challenge: 'cf-mitigated',
        navigationMs: 20, firstResponseMs: 10,
    })
    expect(lines[0]).not.toMatch(/secret|password|private|<html>/)
})

test('writes one redacted JSON line while preserving distributed trace fields', () => {
    const lines = []
    const logger = createLogger({
        writer: line => lines.push(line),
        clock: { now: () => 123456789 },
        pod: 'scraper-pod-7',
    })
    const cyclic = { token: 'nested-token' }
    cyclic.self = cyclic

    logger.info({
        event: 'job_completed',
        requestId: 'request-123',
        jobId: 'job-456',
        mode: 'source',
        attempt: 2,
        queueWaitMs: 120,
        executionMs: 450,
        totalMs: 600,
        outcome: 'success',
        url: 'https://user:pass@example.com/private/path?token=query-secret',
        proxy: { username: 'proxy-user', password: 'proxy-password' },
        cookies: [{ name: 'session', value: 'cookie-secret' }],
        authorization: 'Bearer auth-secret',
        headers: { cookie: 'header-cookie-secret' },
        token: 'turnstile-secret',
        CLIENT_KEY: 'client-secret',
        authToken: 'auth-token-secret',
        encryptionKey: 'encryption-secret',
        payload: 'payload-secret',
        html: '<html>source-secret</html>',
        source: '<html>other-secret</html>',
        cyclic,
    })

    expect(lines).toHaveLength(1)
    expect(lines[0].endsWith('\n')).toBe(true)
    const entry = JSON.parse(lines[0])
    expect(entry).toMatchObject({
        timestamp: 123456789,
        level: 'info',
        event: 'job_completed',
        requestId: 'request-123',
        jobId: 'job-456',
        mode: 'source',
        pod: 'scraper-pod-7',
        attempt: 2,
        queueWaitMs: 120,
        executionMs: 450,
        totalMs: 600,
        outcome: 'success',
        urlOrigin: 'https://example.com',
        urlHostname: 'example.com',
    })
    const serialized = lines[0]
    for (const secret of [
        'user:pass', 'private/path', 'query-secret', 'proxy-user', 'proxy-password',
        'cookie-secret', 'auth-secret', 'header-cookie-secret', 'turnstile-secret',
        'client-secret', 'auth-token-secret', 'encryption-secret', 'payload-secret',
        'source-secret', 'other-secret', 'nested-token',
    ]) {
        expect(serialized).not.toContain(secret)
    }
})

test('survives Errors, cycles, throwing getters, unsafe strings, and writer failures', () => {
    const lines = []
    const logger = createLogger({
        writer: line => lines.push(line),
        pod: 'pod-a',
        maxStringLength: 32,
    })
    const unsafe = {}
    Object.defineProperty(unsafe, 'requestId', {
        enumerable: true,
        get() { throw new Error('getter-secret') },
    })
    unsafe.error = Object.assign(new Error('password=message-secret'), {
        code: 'REDIS_UNAVAILABLE',
    })
    unsafe.message = `<html>${'x'.repeat(200)} source-secret</html> Bearer bearer-secret`
    unsafe.self = unsafe

    expect(() => logger.error(unsafe)).not.toThrow()
    const entry = JSON.parse(lines[0])
    expect(entry.level).toBe('error')
    expect(entry.errorName).toBe('Error')
    expect(entry.errorCode).toBe('REDIS_UNAVAILABLE')
    expect(entry.message.length).toBeLessThanOrEqual(32)
    expect(lines[0]).not.toContain('<html>')
    expect(lines[0]).not.toContain('source-secret')
    expect(lines[0]).not.toContain('bearer-secret')
    expect(lines[0]).not.toContain('message-secret')
    expect(lines[0]).not.toContain('getter-secret')

    const brokenLogger = createLogger({ writer: () => { throw new Error('disk failed') } })
    expect(() => brokenLogger.warn({ event: 'still_safe' })).not.toThrow()
})
