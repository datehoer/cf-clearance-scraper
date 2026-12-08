const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const harness = fs.readFileSync(path.join(__dirname, 'endpoints.test.js'), 'utf8')
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('external E2E harness never boots the application runtime', () => {
    expect(harness).toContain("require('dotenv').config")
    expect(harness).toContain('E2E_BASE_URL')
    expect(harness).toContain('describe.skip')
    expect(harness).not.toContain("require('../src/index')")
    expect(harness).not.toContain('supertest')
    expect(harness).not.toMatch(/global\.(browser|timeOut|browserLimit|requestQueue)/)
})

test('external E2E harness covers every supported mode with the synchronous HTTP API', () => {
    for (const mode of ['source', 'turnstile-min', 'turnstile-max', 'waf-session']) {
        expect(harness).toContain(`mode: '${mode}'`)
    }
    expect(harness).toContain("'x-client-key'")
    expect(harness).toContain('fetch(')
    expect(harness).toContain('270000')
    expect(harness).toContain("engine: 'vm'")
    expect(harness).not.toContain('text.slice')
})

test('E2E script runs the external suite serially', () => {
    expect(packageJson.scripts['test:e2e']).toContain('tests/endpoints.test.js')
    expect(packageJson.scripts['test:e2e']).toContain('--runInBand')
})
