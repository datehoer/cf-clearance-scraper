const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createChallengeSampler } = require('../src/module/challengeSamples')

test('sampling is disabled unless a directory is configured', async () => {
    const page = { screenshot: jest.fn() }
    expect(await createChallengeSampler().capture(page)).toBeNull()
    expect(page.screenshot).not.toHaveBeenCalled()
})

test('reads the default directory after runtime environment loading', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-samples-env-'))
    const previous = process.env.SOURCE_FAILURE_SCREENSHOT_DIR
    delete process.env.SOURCE_FAILURE_SCREENSHOT_DIR
    let sampler
    jest.isolateModules(() => { sampler = require('../src/module/challengeSamples').challengeSampler })
    try {
        process.env.SOURCE_FAILURE_SCREENSHOT_DIR = directory
        const id = await sampler.capture({ screenshot: async () => Buffer.from('png') })
        expect(await fs.readFile(path.join(directory, id), 'utf8')).toBe('png')
    } finally {
        if (previous === undefined) delete process.env.SOURCE_FAILURE_SCREENSHOT_DIR
        else process.env.SOURCE_FAILURE_SCREENSHOT_DIR = previous
        await fs.rm(directory, { recursive: true, force: true })
    }
})

test('bounds screenshot retention, protects unrelated files and removes successful samples', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-samples-test-'))
    try {
        const sampler = createChallengeSampler({ directory, cooldownMs: 0, maxFiles: 2 })
        const page = { screenshot: jest.fn().mockResolvedValue(Buffer.from('png')) }
        await fs.writeFile(path.join(directory, 'keep.txt'), 'keep')
        let id
        for (let i = 0; i < 4; i += 1) id = await sampler.capture(page)
        expect((await fs.readdir(directory)).filter(name => name.endsWith('.png'))).toHaveLength(2)
        expect(await fs.readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe('keep')
        await sampler.discard(id)
        expect((await fs.readdir(directory)).filter(name => name.endsWith('.png'))).toHaveLength(1)
        await sampler.discard('../keep.txt')
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
})

test('times out screenshots without writing late data and rate limits attempts', async () => {
    jest.useFakeTimers()
    try {
        const sampler = createChallengeSampler({ directory: '/unused', timeoutMs: 10 })
        const page = { screenshot: jest.fn().mockReturnValue(new Promise(() => {})) }
        const result = sampler.capture(page)
        await jest.advanceTimersByTimeAsync(11)
        expect(await result).toBeNull()
        expect(await sampler.capture(page)).toBeNull()
        expect(page.screenshot).toHaveBeenCalledTimes(1)
    } finally { jest.useRealTimers() }
})
