const IORedis = require('ioredis')
const { Worker } = require('bullmq')

function requiredInteger(name) {
    const value = Number(process.env[name])
    if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`)
    return value
}

function safeRedisConfig() {
    const host = process.env.REDIS_HOST
    const port = requiredInteger('REDIS_PORT')
    const db = requiredInteger('REDIS_DB')
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
        throw new Error('Fixture worker requires a loopback REDIS_HOST')
    }
    if (port < 1024 || port > 65535 || port === 6379) {
        throw new Error('Fixture worker requires a non-default REDIS_PORT')
    }
    if (db !== 15) throw new Error('Fixture worker requires REDIS_DB=15')
    return { host, port, db }
}

async function main() {
    const connection = new IORedis({
        ...safeRedisConfig(),
        maxRetriesPerRequest: null,
    })
    connection.on('error', () => {})

    const worker = new Worker(
        process.env.QUEUE_NAME,
        async job => {
            process.send?.({ type: 'active', jobId: job.id })
            await new Promise(() => {})
        },
        {
            connection,
            prefix: process.env.QUEUE_PREFIX,
            concurrency: 1,
            lockDuration: 300,
            stalledInterval: 100,
        },
    )
    worker.on('error', () => {})
    await worker.waitUntilReady()
    process.send?.({ type: 'ready' })

    process.on('message', message => {
        if (message?.type === 'crash') process.exit(17)
    })
}

if (process.env.QUEUE_WORKER_FIXTURE === 'true') {
    void main().catch(() => {
        process.send?.({ type: 'startup-error' })
        process.exit(1)
    })
} else {
    test.skip('queue worker child-process fixture', () => {})
}
