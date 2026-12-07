#!/usr/bin/env node
// Fake native cfsolve runner that always reports a solver rejection, so the
// browser recovery path can be exercised without a network or real solver.

let raw = ''
process.stdin.on('data', chunk => { raw += chunk })
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({
        ok: false,
        errorCode: 'CFSOLVE_REJECTED',
        errorDetails: { kind: 'rejected', stage: 'probes' },
    }))
    process.exitCode = 1
})
