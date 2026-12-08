const http = require('node:http')
const crypto = require('node:crypto')
const request = require('supertest')
const IORedis = require('ioredis')
const { Queue, QueueEvents, Worker } = require('bullmq')
const { createApp } = require('../src/app')
const { createJobProducer } = require('../src/queue/jobProducer')
const { createJobProcessor } = require('../src/queue/jobWorker')
const { createPayloadCodec } = require('../src/queue/payloadCodec')
const { createResultStore } = require('../src/queue/resultStore')
const { createJobExecutor } = require('../src/module/jobExecutor')
const { connectBrowser } = require('../src/module/browserConnection')
const { buildBrowserLaunchOptions } = require('../src/module/browserLaunchOptions')
const solveMax = require('../src/endpoints/solveTurnstile.max')

const integration = process.env.RUN_TOKEN_BUDGET_INTEGRATION === 'true' ? test : test.skip

integration('caller deadline reaches real Redis Worker and closes the actual browser operation', async () => {
    if (process.env.REDIS_HOST !== '127.0.0.1' || process.env.REDIS_PORT !== '16379'
        || process.env.REDIS_DB !== '15') throw new Error('Requires isolated loopback Redis DB15:16379')
    const prefix = `budget-${crypto.randomUUID().replaceAll('-', '')}`
    const redis = new IORedis({ host:'127.0.0.1',port:16379,db:15,maxRetriesPerRequest:1,
        enableOfflineQueue:false,connectTimeout:3000,lazyConnect:true })
    const workerRedis = new IORedis({ host:'127.0.0.1',port:16379,db:15,
        maxRetriesPerRequest:null,connectTimeout:3000,lazyConnect:true })
    const server = http.createServer((_req,res) => res.end(
        '<html><body>Fixture<script>window.turnstile={getResponse:()=>""}</script></body></html>'))
    server.requestTimeout = server.headersTimeout = 5000
    let browser, queue, events, worker
    try {
        await Promise.all([redis.connect(),workerRedis.connect(),
            new Promise(resolve => server.listen(0,'127.0.0.1',resolve))])
        ;({ browser } = await connectBrowser(buildBrowserLaunchOptions(process.env)))
        const codec = createPayloadCodec({key:Buffer.alloc(32,17),maxResultBytes:1024*1024})
        const resultStore = createResultStore({redis,codec,prefix,ttlSeconds:5})
        const logs = []
        const logger = {info:x=>logs.push(x),error:x=>logs.push(x)}
        const executor = createJobExecutor({browserManager:{getBrowser:()=>browser},
            browserTimeoutMs:6000,browserCleanupTimeoutMs:1000,logger,
            endpoints:{solveTurnstileMax:solveMax}})
        const processor = createJobProcessor({codec,executor,resultStore,redis:workerRedis,prefix,
            clock:{now:Date.now},cancelPollMs:20,browserTimeoutMs:6000,
            browserCleanupTimeoutMs:1000,backoffMs:50,logger})
        queue = new Queue('token-budget',{connection:redis,prefix})
        events = new QueueEvents('token-budget',{connection:workerRedis,prefix})
        worker = new Worker('token-budget',processor,{connection:workerRedis,prefix,concurrency:1})
        worker.on('error',()=>{})
        events.on('error',()=>{})
        await Promise.all([queue.waitUntilReady(),events.waitUntilReady(),worker.waitUntilReady()])
        const producer = createJobProducer({queue,queueEvents:events,redis,
            redisHealth:{isAccepting:()=>true},codec,resultStore,prefix,maxWaiting:10,
            queueWaitTimeoutMs:3000,requestDeadlineMs:10000,attempts:2,backoffMs:50,
            clock:{now:Date.now},uuid:()=> 'budget-request',logger})
        const app = createApp({config:{},producer,logger})
        const started = Date.now()
        const response = await request(app).post('/cf-clearance-scraper')
            .set('X-Request-Timeout-Ms','1200')
            .send({mode:'turnstile-max',url:`http://127.0.0.1:${server.address().port}/waiting`})
            .timeout({response:4000,deadline:5000}).expect(504)
        expect(response.body.errorCode).toBe('REQUEST_TIMEOUT')
        expect(Date.now()-started).toBeLessThan(4000)
        const jobId = response.headers['x-request-id']
        const job = await queue.getJob(jobId)
        expect(job.data.deadlineAt-job.data.createdAt).toBe(1200)
        for (let i=0;i<100 && browser.contexts().length;i++) {
            await new Promise(resolve=>setTimeout(resolve,50))
        }
        expect(browser.contexts()).toHaveLength(0)
        expect(logs.some(x=>x.event==='token_execution_finished')).toBe(true)
        expect(await resultStore.take(jobId)).toBeNull()
    } finally {
        await worker?.close()
        await events?.close()
        await queue?.close()
        await browser?.close()
        server.closeAllConnections()
        await new Promise(resolve=>server.close(resolve))
        if (redis.status==='ready') {
            let cursor='0'
            do {
                const [next,keys]=await redis.scan(cursor,'MATCH',`${prefix}:*`,'COUNT',100)
                cursor=next
                if(keys.length)await redis.del(...keys)
            } while(cursor!=='0')
        }
        redis.disconnect()
        workerRedis.disconnect()
    }
},45000)
