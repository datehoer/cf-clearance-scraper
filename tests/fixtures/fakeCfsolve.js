#!/usr/bin/env node
// Fake native cfsolve runner for tests: reads the stdin request and prints one
// JSON result. The rejected variant lives in fakeCfsolveRejected.js.

let raw = ''
process.stdin.on('data', chunk => { raw += chunk })
process.stdin.on('end', () => {
    const input = JSON.parse(raw || '{}')
    process.stdout.write(JSON.stringify({
        ok: true,
        result: {
            source: `<html data-url="${input.url}">Jobs</html>`,
            code: 200,
            status: 200,
            finalUrl: input.url,
        },
    }))
})
