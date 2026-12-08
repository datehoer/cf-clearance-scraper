jest.mock('patchright', () => ({
    chromium: { launch: jest.fn().mockRejectedValue(new Error('Legacy Chromium backend was called')) },
    firefox: { launch: jest.fn() },
}), { virtual: true })
const { chromium, firefox } = require('patchright')
const { createBrowserConnector } = require('../src/module/browserConnection')

beforeEach(() => jest.clearAllMocks())

test('launches only Camoufox Firefox using its generated native fingerprint configuration', async () => {
    const browser = { close: jest.fn() }
    const options = { executablePath: '/camoufox/camoufox-bin', headless: false,
        env: { CAMOU_CONFIG_1: 'test-fingerprint' } }
    firefox.launch.mockResolvedValue(browser)
    const generateOptions = jest.fn().mockResolvedValue({ options })
    const connect = createBrowserConnector({ firefoxClient: firefox, generateOptions, startupTimeoutMs: 1000 })
    await expect(connect({ headless: false })).resolves.toEqual({ browser })
    expect(generateOptions).toHaveBeenCalledWith({ headless: false }, 1000)
    expect(firefox.launch).toHaveBeenCalledWith(expect.objectContaining({ ...options, timeout: expect.any(Number) }))
    expect(chromium.launch).not.toHaveBeenCalled()
})

test('does not fall back to Chromium when Camoufox configuration fails', async () => {
    const error = new Error('Camoufox configuration failed')
    const connect = createBrowserConnector({ generateOptions: async () => { throw error } })
    await expect(connect({})).rejects.toBe(error)
    expect(firefox.launch).not.toHaveBeenCalled()
    expect(chromium.launch).not.toHaveBeenCalled()
})
