const { EventEmitter } = require('events')
const { createBrowserPage } = require('../src/module/browserConnection')

test('keeps the native Firefox fingerprint and stops the solver on close', async () => {
    jest.useFakeTimers()
    const page = Object.assign(new EventEmitter(), {
        addInitScript: jest.fn().mockResolvedValue(),
        $$: jest.fn().mockResolvedValue([]),
        evaluate: jest.fn().mockResolvedValue([]),
    })
    try {
        await expect(createBrowserPage({ newPage: async () => page })).resolves.toBe(page)
        expect(page.addInitScript).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(0)
        expect(page.$$).toHaveBeenCalledWith('[name="cf-turnstile-response"]')
        page.emit('close')
        await jest.advanceTimersByTimeAsync(0)
        expect(jest.getTimerCount()).toBe(0)
    } finally { jest.useRealTimers() }
})
