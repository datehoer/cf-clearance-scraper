const { EventEmitter } = require('node:events')
const { checkTurnstile, startTurnstileSolver } = require('../src/module/turnstile')

function solverPage(path, click) {
    const page = new EventEmitter()
    const parent = {
        scrollIntoViewIfNeeded: jest.fn().mockResolvedValue(),
        boundingBox: jest.fn().mockResolvedValue({ x: 10, y: 20, width: 300, height: 60 }),
    }
    page.$$ = jest.fn().mockResolvedValue(path === 'field'
        ? [{ evaluateHandle: jest.fn().mockResolvedValue(parent) }] : [])
    page.evaluate = jest.fn().mockResolvedValue([{ x: 10, y: 20, w: 300, h: 60 }])
    page.mouse = { click }
    return page
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
})

test.each(['field', 'fallback'])('serializes slow %s clicks beyond the old five-second check timeout', async path => {
    let pending = 0
    let maximumPending = 0
    const click = jest.fn(async () => {
        pending += 1
        maximumPending = Math.max(maximumPending, pending)
        await new Promise(resolve => setTimeout(resolve, 9000))
        pending -= 1
    })
    const page = solverPage(path, click)
    const stop = startTurnstileSolver(page)
    try {
        await jest.advanceTimersByTimeAsync(6500)
        expect(click).toHaveBeenCalledTimes(1)
        expect(pending).toBe(1)
        await jest.advanceTimersByTimeAsync(4000)
        expect(click).toHaveBeenCalledTimes(2)
        expect(maximumPending).toBe(1)
    } finally {
        stop()
        await jest.advanceTimersByTimeAsync(10000)
    }
    expect(pending).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
})

test.each(['field', 'fallback'])('preserves normal %s detection and click coordinates', async path => {
    const click = jest.fn().mockResolvedValue()
    expect(await checkTurnstile(solverPage(path, click))).toBe(true)
    expect(click.mock.calls).toEqual([[40, 50]])
    expect(jest.getTimerCount()).toBe(0)
})

test('stops scheduling after the page closes during an outstanding click', async () => {
    let rejectClick
    const click = jest.fn(() => new Promise((_resolve, reject) => { rejectClick = reject }))
    const page = solverPage('field', click)
    startTurnstileSolver(page)
    await jest.advanceTimersByTimeAsync(0)
    page.emit('close')
    rejectClick(new Error('Target page has been closed'))
    await jest.advanceTimersByTimeAsync(10000)
    expect(click).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})

test('stopping while detection is pending prevents a later click', async () => {
    let finishQuery
    const click = jest.fn().mockResolvedValue()
    const page = solverPage('field', click)
    page.$$ = jest.fn(() => new Promise(resolve => { finishQuery = resolve }))
    const stop = startTurnstileSolver(page)
    stop()
    finishQuery([{ evaluateHandle: async () => ({
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 60 }),
    }) }])
    await jest.advanceTimersByTimeAsync(10000)
    expect(click).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
})

test('a failed check can be retried without a detached timer', async () => {
    const click = jest.fn().mockResolvedValue()
    const page = solverPage('field', click)
    page.$$.mockRejectedValueOnce(new Error('Execution context was destroyed'))
    const stop = startTurnstileSolver(page)
    await jest.advanceTimersByTimeAsync(1000)
    stop()
    expect(click).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
})
