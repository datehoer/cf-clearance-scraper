const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const repositoryRoot = path.join(__dirname, '..')
const dockerfile = fs.readFileSync(path.join(repositoryRoot, 'Dockerfile'), 'utf8')
const compose = fs.readFileSync(path.join(repositoryRoot, 'docker-compose.yml'), 'utf8')
const readme = fs.readFileSync(path.join(repositoryRoot, 'README.md'), 'utf8')

const APPROVED_COMPOSE_ENV = [
    'PORT',
    'REDIS_HOST',
    'REDIS_PORT',
    'REDIS_DB',
    'QUEUE_PREFIX',
    'QUEUE_NAME',
    'WORKER_CONCURRENCY',
    'QUEUE_MAX_WAITING',
    'QUEUE_WAIT_TIMEOUT_MS',
    'BROWSER_TIMEOUT_MS',
    'REQUEST_DEADLINE_MS',
    'JOB_ATTEMPTS',
    'JOB_BACKOFF_MS',
    'RESULT_TTL_SECONDS',
    'MAX_RESULT_BYTES',
    'RESULT_COMPRESSION',
    'REDIS_MEMORY_REJECT_PERCENT',
    'QUEUE_ENCRYPTION_KEY',
    'CLIENT_KEY',
    'AUTH_TOKEN',
    'BROWSER_HEADLESS',
    'BROWSER_DISABLE_XVFB',
    'BROWSER_RECYCLE_MAX_JOBS',
    'BROWSER_RECYCLE_HEAP_USED_BYTES',
    'BROWSER_RETRY_DELAY_MS',
]

function indentedBlock(source, header, indentation) {
    const lines = source.split(/\r?\n/)
    const start = lines.findIndex(line => line === `${' '.repeat(indentation)}${header}:`)
    expect(start).toBeGreaterThanOrEqual(0)

    const block = []
    for (const line of lines.slice(start + 1)) {
        const content = line.trim()
        const leadingSpaces = line.match(/^ */)[0].length
        if (content && !content.startsWith('#') && leadingSpaces <= indentation) break
        block.push(line)
    }
    return block.join('\n')
}

function isIgnoredByGit(candidate) {
    return spawnSync('git', [
        '-c',
        'core.excludesFile=/dev/null',
        'check-ignore',
        '--quiet',
        '--no-index',
        candidate,
    ], {
        cwd: repositoryRoot,
    }).status === 0
}

test('keeps local environment credentials out of Git', () => {
    expect(isIgnoredByGit('.env')).toBe(true)
    expect(isIgnoredByGit('.env.local')).toBe(true)
    expect(isIgnoredByGit('.env.production')).toBe(true)
    expect(isIgnoredByGit('.env.example')).toBe(false)
})

test('uses a pinned Debian Node LTS base image', () => {
    expect(dockerfile).toContain('FROM node:20-trixie')
    expect(dockerfile).not.toContain('FROM node:latest')
})

test('packages pinned Camoufox and its matching Python driver without a legacy browser', () => {
    expect(dockerfile).toContain('CAMOUFOX_VERSION=156.0.1-beta.36')
    expect(dockerfile).toContain('CAMOUFOX_SHA256=72637885ee67c93466ad377831c647192f8f08fb5c6fd9279de1320b49dd2b53')
    expect(dockerfile).toContain('CAMOUFOX_PYTHON=/opt/camoufox/bin/python')
    expect(dockerfile).toContain('CAMOUFOX_EXECUTABLE=/opt/camoufox-browser/camoufox-bin')
    expect(dockerfile).toContain('-r /tmp/requirements-browser.txt')
    expect(dockerfile).not.toMatch(/clark-browser|CHROME_BIN|CHROME_PATH/)
})

test('installs npm dependencies from the lockfile without updating them during image build', () => {
    expect(dockerfile).toContain('npm ci --fetch-timeout=60000 --fetch-retries=1')
    expect(dockerfile).not.toContain('RUN npm update')
})

test('uses the display lifecycle entrypoint under tini', () => {
    const activeCommands = dockerfile
        .split(/\r?\n/)
        .filter(line => line.startsWith('CMD '))

    expect(activeCommands).toEqual(['CMD ["/app/docker-entrypoint.sh"]'])
    expect(dockerfile).not.toContain('npm i -g pm2')
    expect(dockerfile).not.toContain('pm2-runtime')
})

test('provides a disposable healthy Redis 6.2 dependency for local development', () => {
    expect(compose).toContain('image: redis:6.2-alpine')
    expect(compose).toContain('["redis-server", "--save", "", "--appendonly", "no"]')
    expect(compose).toContain('["CMD", "redis-cli", "ping"]')
    expect(compose).toContain('condition: service_healthy')
    const applicationService = indentedBlock(compose, 'cf-clearance-scraper', 2)
    expect(applicationService).toMatch(/^    shm_size: 256m$/m)
    expect(applicationService).toMatch(/^    cpus: 0.8$/m)
    expect(applicationService).toMatch(/^    mem_limit: 2g$/m)
    expect(applicationService).toMatch(/^    memswap_limit: 2g$/m)
    expect(applicationService).toMatch(/^    pids_limit: 384$/m)
    expect(applicationService).toMatch(/^    stop_grace_period: 280s$/m)
})

test('uses only the approved distributed runtime environment variables in Compose', () => {
    const applicationService = indentedBlock(compose, 'cf-clearance-scraper', 2)
    const environment = indentedBlock(applicationService, 'environment', 4)
    const activeNames = environment
        .split(/\r?\n/)
        .map(line => line.match(/^ {6}([A-Za-z_][A-Za-z0-9_]*):/)?.[1])
        .filter(Boolean)

    expect([...activeNames].sort()).toEqual([...APPROVED_COMPOSE_ENV].sort())
    const encodedKey = environment.match(/^\s+QUEUE_ENCRYPTION_KEY:\s*["']?([^\s"']+)/m)?.[1]
    expect(Buffer.from(encodedKey || '', 'base64')).toHaveLength(32)
    expect(environment).toContain('LOCAL DEVELOPMENT ONLY')
})

test('documents distributed operations while retaining the public API examples and disclaimer', () => {
    expect(readme).toContain('combined API and Worker')
    expect(readme).toContain('Redis DB 5')
    expect(readme).toContain('replicas × `WORKER_CONCURRENCY`')
    expect(readme).toContain('3 replicas × `WORKER_CONCURRENCY=1` = 3 concurrent jobs')
    expect(readme).not.toContain('3 replicas × 6 workers = 18')
    expect(readme).toContain('`/startupz`')
    expect(readme).toContain('`/readyz`')
    expect(readme).toContain('`/livez`')
    expect(readme).toContain('at-least-once')
    expect(readme).toContain('429')
    expect(readme).toContain('503')
    expect(readme).toContain('504')
    expect(readme).toContain('| 503 | Redis is unavailable, Redis crossed its memory high-water mark, the browser is temporarily unavailable, or a completed result is unavailable; there is no local fallback |')
    expect(readme).toContain('250 seconds')
    expect(readme).toContain('110 seconds')
    expect(readme).toContain('120 seconds')
    expect(readme).toContain('270 seconds')
    expect(readme).toContain('## Create Cloudflare WAF Session')
    expect(readme).toContain('## Disclaimer of Liability')
    expect(readme).not.toContain('-e browserLimit=')
    expect(readme).not.toContain(['process', 'env', 'browserLimit'].join('.'))
    expect(readme).not.toContain(['process', 'env', 'timeOut'].join('.'))
})

test('documents the current GitOps topology and timeout boundaries', () => {
    expect(readme).not.toContain('This repo will no longer receive updates')
    expect(readme).toContain('teams/crawler/prod-core/cf-clearance-scraper-prod.yaml')
    expect(readme).toContain('Deployment replicas and HPA min/max together')
    expect(readme).toContain('parent and child Argo CD Applications use automated sync')
    expect(readme).toContain('185 seconds')
    expect(readme).toContain('separate inbound request-receive guard')
    expect(readme).not.toContain('110 + 60 < 175 < 185 < 200')
    expect(readme).toContain('Redis high-water admission can reject new requests with 503 even while `/readyz` remains 200')
    expect(readme).not.toContain('Supply `QUEUE_ENCRYPTION_KEY`, `CLIENT_KEY`, and `AUTH_TOKEN` from Kubernetes Secrets')
})

test('documents the complete browser environment surface', () => {
    expect(readme).toContain('`CAMOUFOX_PYTHON`')
    expect(readme).toContain('`CAMOUFOX_EXECUTABLE`')
    expect(readme).toContain('`BROWSER_LOCALE`')
    expect(readme).toContain('`HOSTNAME` is used only to label structured logs')
    expect(readme).not.toContain('Only the uppercase names below are supported')
})
