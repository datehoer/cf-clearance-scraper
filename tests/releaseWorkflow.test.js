const fs = require('fs')
const path = require('path')
const { spawnSync } = require('node:child_process')

const workflow = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'github-actions-release.yml'),
    'utf8',
)

function step(name) {
    const marker = `      - name: ${name}`
    const start = workflow.indexOf(marker)
    expect(start).toBeGreaterThanOrEqual(0)
    const next = workflow.indexOf('\n      - ', start + marker.length)
    return workflow.slice(start, next === -1 ? workflow.length : next)
}

function scriptAfterRunLine(lines, runLine) {
    const script = []
    for (const line of lines.slice(runLine + 1)) {
        if (line.startsWith('          ')) {
            script.push(line.slice(10))
            continue
        }
        if (line.length === 0) {
            script.push('')
            continue
        }
        break
    }
    return script.join('\n')
}

function runScript(name) {
    const lines = step(name).split('\n')
    const runLine = lines.findIndex(line => line === '        run: |')
    expect(runLine).toBeGreaterThanOrEqual(0)
    return scriptAfterRunLine(lines, runLine)
}

function allRunScripts() {
    const lines = workflow.split('\n')
    return lines.flatMap((line, index) => (
        line === '        run: |' ? [scriptAfterRunLine(lines, index)] : []
    ))
}

function isInsideDoubleQuotes(line, position) {
    let quoted = false
    for (let index = 0; index < position; index += 1) {
        if (line[index] !== '"') continue
        let escapes = 0
        for (let cursor = index - 1; cursor >= 0 && line[cursor] === '\\'; cursor -= 1) {
            escapes += 1
        }
        if (escapes % 2 === 0) quoted = !quoted
    }
    return quoted
}

function renderSafeDispatchValues(script, environment) {
    return script
        .replaceAll('${{ github.event.inputs.tag }}', environment.RELEASE_VERSION)
        .replaceAll(
            '${{ github.event.inputs.promote_existing_image }}',
            environment.PROMOTE_EXISTING_IMAGE,
        )
        .replaceAll(
            '${{ github.event.inputs.push_release_docker_tag }}',
            environment.PUSH_RELEASE_DOCKER_TAG,
        )
        .replaceAll('${{ github.ref }}', environment.GITHUB_REF)
}

function validateDispatchRef(overrides = {}) {
    const environment = {
        ...process.env,
        COMPONENT: 'cf-clearance-scraper',
        RELEASE_VERSION: 'v1.2.3',
        PROMOTE_EXISTING_IMAGE: 'no',
        PUSH_RELEASE_DOCKER_TAG: 'yes',
        EXPECTED_SOURCE_DIGEST: `sha256:${'a'.repeat(64)}`,
        GITHUB_REF: 'refs/heads/main',
        ...overrides,
    }
    const script = [
        runScript('Validate Promotion Request'),
        runScript('Validate Branch'),
    ].map(value => renderSafeDispatchValues(value, environment)).join('\n')

    return spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], {
        encoding: 'utf8',
        env: environment,
    })
}

function promoteExistingImage(overrides = {}) {
    const digest = `sha256:${'a'.repeat(64)}`
    const environment = {
        ...process.env,
        AWS_REGION: 'us-west-2',
        PROJECT: 'atscrawler',
        COMPONENT: 'cf-clearance-scraper',
        RELEASE_VERSION: 'v1.2.3',
        EXPECTED_SOURCE_DIGEST: digest,
        STUB_SOURCE_DIGEST: digest,
        STUB_RELEASE_DIGEST: digest,
        STUB_IMAGE_MANIFEST: '{"schemaVersion":2}',
        ...overrides,
    }
    const awsStub = `
aws() {
    case "$*" in
        *"batch-get-image"*) printf '%s\\n' "$STUB_IMAGE_MANIFEST" ;;
        *"put-image"*) return 0 ;;
        *"imageTag=$COMPONENT-$RELEASE_VERSION"*) printf '%s\\n' "$STUB_SOURCE_DIGEST" ;;
        *"imageTag=$COMPONENT-release"*) printf '%s\\n' "$STUB_RELEASE_DIGEST" ;;
        *) printf 'unexpected aws call: %s\\n' "$*" >&2; return 97 ;;
    esac
}`

    return spawnSync('bash', [
        '-c',
        `set -euo pipefail\n${awsStub}\n${runScript('Promote Existing Image')}`,
    ], {
        encoding: 'utf8',
        env: environment,
    })
}

test('declares an explicit opt-in for promoting an existing immutable image', () => {
    expect(workflow).toMatch(/promote_existing_image:\n\s+description:/)
    expect(workflow).toMatch(/promote_existing_image:[\s\S]*?default: "no"[\s\S]*?options:\n\s+- "yes"\n\s+- "no"/)
    expect(workflow).toMatch(/source_image_digest:\n\s+description:[\s\S]*?type: string/)
})

test('passes every dispatch input to shell only through quoted environment variables', () => {
    expect(workflow).toContain('RELEASE_VERSION: ${{ github.event.inputs.tag }}')
    const scripts = allRunScripts()
    const shellSource = scripts.join('\n')
    expect(shellSource).not.toContain('${{ github.event.inputs.')

    for (const variable of [
        'RELEASE_VERSION',
        'PROMOTE_EXISTING_IMAGE',
        'PUSH_RELEASE_DOCKER_TAG',
        'EXPECTED_SOURCE_DIGEST',
    ]) {
        const token = `$${variable}`
        const references = scripts.flatMap(script => (
            script.split('\n').flatMap(line => {
                const positions = []
                for (let position = line.indexOf(token); position !== -1; position = line.indexOf(
                    token,
                    position + token.length,
                )) {
                    positions.push({ line, position })
                }
                return positions
            })
        ))
        expect(references.length).toBeGreaterThan(0)
        for (const reference of references) {
            expect(isInsideDoubleQuotes(reference.line, reference.position)).toBe(true)
        }
    }
})

test('rejects shell syntax in a dispatch tag without evaluating it', () => {
    const environment = {
        ...process.env,
        RELEASE_VERSION: 'v1.2.3$(printf PWNED >&2)',
    }
    const script = renderSafeDispatchValues(runScript('Validate Tag Format'), environment)
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], {
        encoding: 'utf8',
        env: environment,
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Invalid tag format')
    expect(result.stderr).not.toContain('PWNED')
})

test('runs every dispatch and source-ref guard before checkout and image build', () => {
    const tagValidation = workflow.indexOf('      - name: Validate Tag Format')
    const promotionValidation = workflow.indexOf('      - name: Validate Promotion Request')
    const refValidation = workflow.indexOf('      - name: Validate Branch')
    const checkout = workflow.indexOf('      - uses: actions/checkout@v4')
    const build = workflow.indexOf('      - name: Build and Push Release Image')

    expect(tagValidation).toBeGreaterThanOrEqual(0)
    expect(tagValidation).toBeLessThan(promotionValidation)
    expect(promotionValidation).toBeLessThan(refValidation)
    expect(refValidation).toBeLessThan(checkout)
    expect(checkout).toBeLessThan(build)
})

test.each([
    ['normal main build', {}, 0],
    ['normal master build', { GITHUB_REF: 'refs/heads/master' }, 0],
    ['normal tag build', { GITHUB_REF: 'refs/tags/cf-clearance-scraper-v1.2.3' }, 1],
    ['normal feature build', { GITHUB_REF: 'refs/heads/feature' }, 1],
    ['matching tag promotion', {
        GITHUB_REF: 'refs/tags/cf-clearance-scraper-v1.2.3',
        PROMOTE_EXISTING_IMAGE: 'yes',
    }, 0],
    ['mismatched tag promotion', {
        GITHUB_REF: 'refs/tags/cf-clearance-scraper-v1.2.2',
        PROMOTE_EXISTING_IMAGE: 'yes',
    }, 1],
    ['promotion without release publication', {
        GITHUB_REF: 'refs/tags/cf-clearance-scraper-v1.2.3',
        PROMOTE_EXISTING_IMAGE: 'yes',
        PUSH_RELEASE_DOCKER_TAG: 'no',
    }, 1],
    ['promotion with malformed recorded digest', {
        GITHUB_REF: 'refs/tags/cf-clearance-scraper-v1.2.3',
        PROMOTE_EXISTING_IMAGE: 'yes',
        EXPECTED_SOURCE_DIGEST: 'sha256:not-a-digest',
    }, 1],
])('%s has the required source ref gate', (_label, environment, expectedStatus) => {
    const result = validateDispatchRef(environment)

    expect({ stdout: result.stdout, stderr: result.stderr }).toEqual({
        stdout: expect.any(String),
        stderr: expect.any(String),
    })
    expect(result.status).toBe(expectedStatus)
})

test.each([
    ['matching recorded and release digests', {}, 0, null],
    ['source digest different from the recorded digest', {
        STUB_SOURCE_DIGEST: `sha256:${'b'.repeat(64)}`,
    }, 1, 'Immutable tag digest differs from the recorded source digest'],
    ['release digest different from the source digest', {
        STUB_RELEASE_DIGEST: `sha256:${'b'.repeat(64)}`,
    }, 1, 'Release digest does not match immutable source digest'],
])('promotion rejects unsafe image state: %s', (
    _label,
    environment,
    expectedStatus,
    expectedError,
) => {
    const result = promoteExistingImage(environment)

    expect(result.status).toBe(expectedStatus)
    if (expectedError === null) {
        expect(result.stdout).toBe('')
    } else {
        expect(result.stdout).toContain(expectedError)
    }
    expect(result.stderr).toBe('')
})

test('promotion requires release-tag publication from the exact matching Git tag', () => {
    const validation = step('Validate Promotion Request')
    expect(workflow).toContain(
        'PROMOTE_EXISTING_IMAGE: ${{ github.event.inputs.promote_existing_image }}',
    )
    expect(workflow).toContain(
        'PUSH_RELEASE_DOCKER_TAG: ${{ github.event.inputs.push_release_docker_tag }}',
    )
    expect(validation).toContain('if [ "$PROMOTE_EXISTING_IMAGE" = "yes" ]')
    expect(validation).toContain('if [ "$PUSH_RELEASE_DOCKER_TAG" != "yes" ]')
    expect(validation).toContain('refs/tags/$COMPONENT-$RELEASE_VERSION')
    expect(validation).toContain('if [ "$GITHUB_REF" != "$EXPECTED_REF" ]')
    expect(validation).toContain('EXPECTED_SOURCE_DIGEST')
    expect(validation).toContain('^sha256:[0-9a-f]{64}$')
    expect(validation).toContain('exit 1')
})

test('normal image build is skipped during promotion', () => {
    const build = step('Build and Push Release Image')
    expect(build).toContain("if: ${{ github.event.inputs.promote_existing_image != 'yes' }}")
})

test('promotion copies the existing ECR manifest and verifies the release digest', () => {
    const promotion = step('Promote Existing Image')
    expect(promotion).toContain("if: ${{ github.event.inputs.promote_existing_image == 'yes' }}")
    expect(promotion).toContain('aws ecr batch-get-image')
    expect(promotion).toContain('aws ecr put-image')
    expect(promotion).toContain('aws ecr describe-images')
    expect(promotion).toContain('SOURCE_DIGEST')
    expect(promotion).toContain('RELEASE_DIGEST')
    expect(promotion).toContain('imageDigest="$SOURCE_DIGEST"')
    expect(promotion).toMatch(/if \[ "\$SOURCE_DIGEST" != "\$EXPECTED_SOURCE_DIGEST" \]/)
    expect(promotion).toMatch(/if \[ "\$RELEASE_DIGEST" != "\$SOURCE_DIGEST" \]/)
    expect(promotion).not.toContain('docker build')
})
