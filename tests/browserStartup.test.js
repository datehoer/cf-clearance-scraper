const { createBrowserConnector } = require('../src/module/browserConnection')

test('delegates bounded startup to Camoufox Firefox and keeps the manager contract', async () => {
    const browser = { close: jest.fn() }
    const firefoxClient = { launch: jest.fn().mockResolvedValue(browser) }
    const generateOptions = jest.fn().mockResolvedValue({ options: { headless: false, executablePath: '/browser' } })
    const connect = createBrowserConnector({ firefoxClient, generateOptions, startupTimeoutMs: 1234 })
    await expect(connect({ headless: false, executablePath: '/browser' })).resolves.toEqual({ browser })
    expect(firefoxClient.launch).toHaveBeenCalledWith({ headless: false, executablePath: '/browser', timeout: expect.any(Number) })
})

test('reports a launch failure to the manager so its retry policy applies', async () => {
    const error = new Error('browser startup failed')
    const connect = createBrowserConnector({
        firefoxClient: { launch: jest.fn().mockRejectedValue(error) },
        generateOptions: async () => ({ options: {} }),
    })
    await expect(connect({})).rejects.toBe(error)
})
