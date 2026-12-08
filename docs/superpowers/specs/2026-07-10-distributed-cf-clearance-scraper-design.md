# CF Clearance Scraper 同步分布式架构设计

- 日期：2026-07-10
- 状态：已确认
- 范围：应用代码、容器运行时和 Kubernetes 部署配置
- API 兼容性：保留现有同步 HTTP 请求、body 字段与响应格式；环境变量配置为一次性破坏性升级

## 1. 摘要

本项目将从“每个 Pod 维护本地请求队列”升级为“所有 Pod 通过 Redis 共享一个可靠任务队列”。每个 Pod 同时运行 Express API、BullMQ Producer/QueueEvents、BullMQ Worker 和一个 Chromium 实例。请求无论进入哪个 Pod，都必须先写入 Redis；任意空闲 Pod 都可以领取并执行任务，原 API Pod 保持 HTTP 连接并等待结果。

最终方案的核心决定如下：

1. 保留同步 API，不引入 `jobId + polling` 的异步接口。
2. API 和 Worker 放在同一个 Pod、同一个 Deployment 中。
3. 使用 BullMQ 和 Redis DB 5 提供全局队列；不保留本地执行或本地队列回退。
4. 使用 `replicas × WORKER_CONCURRENCY` 表示全局浏览器容量。
5. 接受 Redis 或 API Pod 故障时在途 HTTP 请求失败，由调用方重试。
6. 只支持新的大写环境变量，不兼容旧变量。

## 2. 现状与问题

当前应用在一个 Node.js 进程中维护：

- 一个全局 Chromium 实例；
- 每请求一个独立 browser context；
- 一个进程内 FIFO 队列；
- `browserLimit=20` 的本地并发限制；
- `queueTimeout=120000` 和 `timeOut=60000`；
- 永远返回 200 的 `/health`。

当前线上部署事实：

- Deployment 只有 1 个副本；
- 更新策略为 `Recreate`；
- HPA 已启用，但 `minReplicas=maxReplicas=1`；
- Pod 资源为 500m/1Gi requests 和 2 CPU/2Gi limits；
- `/dev/shm` 为 1Gi 内存卷；
- startup、readiness、liveness 全部调用 `/health`；
- Ingress 的 read/send timeout 均为 180 秒。

最近约 20 小时的生产指标显示：

- 峰值并发为 14；
- 峰值 5 分钟任务启动速率约为 0.69/s；
- 队列峰值为 0；
- CPU 峰值约为 0.95 核；
- 内存峰值约为 1.94Gi；
- 容器曾在约 10 个活跃请求时以 `OOMKilled`、exit code 137 重启。

因此，当前 `browserLimit=20` 不是安全容量。单纯增加 replicas 虽然能让 Kubernetes 分流 HTTP 请求，却无法提供全局公平排队，并可能让一个 Pod 长时间排队而另一个 Pod 空闲。

## 3. 目标

### 3.1 功能目标

- 保持 `POST /cf-clearance-scraper` 同步返回。
- 让任意 Pod 接收的任务都能由任意空闲 Pod 执行。
- 通过修改 Deployment replicas 横向增加总浏览器容量。
- 对排队、执行、结果返回和整体请求设置明确截止时间。
- 支持 Worker 崩溃后的任务恢复和有限重试。
- 支持客户端中断后的任务取消和 browser context 清理。
- 支持无中断滚动更新和受控缩容。

### 3.2 非目标

- 不提供异步查询 API。
- 不保证 exactly-once；系统采用 at-least-once 语义。
- 第一阶段不建设专用或高可用 Redis。
- 第一阶段不启用 HPA/KEDA 自动扩缩容。
- 不实现本地队列回退或双执行模式。
- 不兼容 `browserLimit`、`timeOut`、`queueTimeout` 等旧环境变量。
- 不保证 API Pod 被强制终止后原 TCP/HTTP 连接可以恢复。

## 4. 方案比较

### 4.1 Kubernetes Service + Pod 本地队列

优点是改动小。缺点是每个 Pod 的排队状态互不相知，长任务会造成容量分配不均。该方案不满足全局调度目标。

### 4.2 自研负载感知网关

网关可选择最空闲 Pod，但需要自行处理服务发现、并发预留、竞态、网关 HA 和 POST 重试，相当于重新实现调度器。该方案复杂度高于收益。

### 4.3 Redis 可靠全局队列

API 把任务写入 Redis，所有 Pod 的 Worker 竞争消费，原 API Pod 等待完成事件。该方案提供全局排队、Worker 崩溃恢复和自然的横向扩容，因此被选中。

## 5. 总体架构

```text
                            Redis 172.31.60.188:6379/5
                         BullMQ 全局任务队列与临时结果
                              ▲               │
                              │               ▼
Client -> Ingress -> Service -> Pod A       Pod B       Pod C
                              │             │           │
                              ├ Express API ├ Express   ├ Express
                              ├ Producer    ├ Producer  ├ Producer
                              ├ QueueEvents ├ Events    ├ Events
                              ├ Worker      ├ Worker    ├ Worker
                              └ Chromium    └ Chromium  └ Chromium
```

每个 Pod 都是可互换的无状态副本，并包含：

- Express HTTP API；
- BullMQ Queue Producer；
- BullMQ QueueEvents；
- BullMQ Worker；
- BrowserManager 管理的一个 Chromium；
- Prometheus metrics 和结构化日志；
- 生命周期及优雅退出控制器。

Service 只负责把同步 HTTP 请求分配给 Ready Pod。真正的浏览器任务分配由 Redis/BullMQ 完成，不要求 HTTP 请求与 Worker 在同一个 Pod。

## 6. 模块边界

### 6.1 Config

读取并校验环境变量，生成不可变的运行配置。发现旧变量、非法数字、超时关系不成立或缺少必需 Secret 时，进程以非零状态退出。日志只输出脱敏后的有效配置。

### 6.2 BrowserManager

负责 Chromium 启动、重连、状态和关闭。它暴露：

- `isReady()`；
- `createContext()`；
- `close()`；
- 浏览器重启和连接状态指标。

Worker 仅在 BrowserManager ready 时领取任务；浏览器断开时暂停 Worker，重连成功后恢复。

### 6.3 JobProcessor

将现有四种 mode 的执行逻辑统一为一个接口：

```text
executeJob({ mode, url, siteKey, proxy, deadlineAt, signal })
```

该模块通过依赖注入使用 BrowserManager，不再读取 `global.browser`。所有 endpoint 都接收 AbortSignal，并通过幂等的 `safeCloseContext()` 关闭 context，避免重复关闭导致 `Target.disposeBrowserContext` 错误。

### 6.4 QueueAdapter

封装 BullMQ Queue、Worker 和 QueueEvents。HTTP 层不能直接调用 JobProcessor；所有生产请求都必须通过 QueueAdapter。

### 6.5 ResultStore

负责压缩、加密、保存、一次性读取和过期清理结果。BullMQ job return value 只保存结果元数据，不保存完整 HTML、Cookie 或 token。

### 6.6 LifecycleManager

统一处理 readiness、draining、SIGTERM、HTTP server、Worker、BrowserManager 和 Redis 连接的关闭顺序。

## 7. 请求数据流

1. Express 校验 body、`CLIENT_KEY` 和认证信息。
2. API 生成 UUID `requestId/jobId`、`createdAt`、`deadlineAt` 和 schema version。
3. `clientKey` 和 `authToken` 不进入任务载荷。
4. URL、mode、siteKey 和 proxy 参数使用 AES-256-GCM 加密后写入 BullMQ。
5. API 通过 QueueEvents 等待该 job 完成，最长不超过绝对 deadline。
6. 任意 Pod 的 Worker 领取任务，解密参数，并调用 JobProcessor。
7. Worker 压缩并加密结果，写入 `cfcs:result:<jobId>`，TTL 为 60 秒。
8. Worker 完成 BullMQ job，return value 只包含结果 key、状态、编码和大小。
9. 原 API Pod 收到完成事件，一次性读取并删除结果 key，解密并返回现有响应格式。
10. API 在 finally 中清理 QueueEvents 监听器、超时器和取消标记。

请求不会因为进入的 Pod 有空闲槽而绕过 Redis。

## 8. 队列、重试与取消语义

### 8.1 At-least-once

Worker 失联或 Pod 崩溃后，BullMQ 会把 stalled job 重新放回 waiting 或标记失败。任务因此可能执行超过一次。抓取 source、生成 token 或 WAF session 都必须容忍重复尝试。

### 8.2 重试

- 最大尝试次数为 2。
- 只重试明确标记为 transient 的浏览器、网络或 Worker 中断错误。
- 参数错误、认证错误、结果过大和不可恢复的页面错误不重试。
- 第二次尝试前检查绝对 deadline；剩余时间不足时直接失败。
- 默认 backoff 为 1 秒。

### 8.3 客户端断开

- waiting/delayed job：API 删除任务。
- active job：API 写入短 TTL 的取消标记。
- Worker 定期检查取消状态，并触发 AbortController 关闭 browser context。
- Worker 完成后发现请求已取消时，不保留结果。

### 8.4 全局背压

API 在入队前读取 BullMQ waiting count。达到 `QUEUE_MAX_WAITING` 时返回 429。检查与入队不是同一个事务，因此多个 API Pod 并发时允许出现最多约 replicas 数量的短暂超额；这是被接受的保护性软上限。

Redis 内存比例由后台任务定期读取。当 `used_memory / maxmemory` 达到 `REDIS_MEMORY_REJECT_PERCENT` 时，所有 Pod 停止接收新任务并返回 503，现有任务继续处理。

## 9. 超时预算

```text
0s                    110s              170s      175s       200s
|---- 最长全局排队 ----|---- 浏览器执行 ----|-- 返回 --|           |
                                               应用截止    Ingress 截止
```

- 全局请求 deadline：175 秒；
- 最大排队时间：110 秒；
- 单次浏览器执行上限：60 秒；
- Ingress read/send timeout：200 秒；
- 所有等待、重试和执行都受同一个绝对 `deadlineAt` 约束。

应用层 deadline 是最终依据，不能只依赖 Node server timeout 或 Ingress timeout。

## 10. HTTP 错误契约

| 场景 | HTTP 状态 | 行为 |
|---|---:|---|
| 参数错误 | 400 | 不入队 |
| 认证失败 | 401 | 不入队 |
| 全局等待任务达到上限 | 429 | 返回 `Retry-After` |
| 排队超过 110 秒 | 429 | 删除 waiting job |
| Redis 不可用或达到内存高水位 | 503 | 不回退本地执行 |
| 浏览器执行超时 | 504 | 取消并关闭 context |
| 整体超过 175 秒 | 504 | 取消并清理任务 |
| Worker 非超时执行错误 | 500 | 保留 `{code, message}` 响应结构 |
| 未知路由 | 404 | 保持现有行为 |

## 11. Redis 设计与已接受风险

第一阶段使用：

- host：`172.31.60.188`；
- port：`6379`；
- DB：`5`；
- BullMQ prefix：`cfcs`；
- queue name：`cf-clearance-scraper-v1`。

已验证该实例为 Redis 6.2.11 standalone master，无 replica，AOF 关闭，maxmemory 约 44.7Gi，策略为 `allkeys-lru`。当前使用约 17.07Gi，DB 5 只有 1 个 key。

逻辑 DB 不隔离内存和淘汰策略。实例达到 maxmemory 时，DB 5 的任务、锁或结果 key 可能被淘汰。团队接受以下语义：

- Redis 重启、不可用或 key 被淘汰时，在途请求可以失败；
- 调用方负责重试；
- 应用不切换到本地执行；
- 通过内存、eviction 和队列告警降低风险；
- 后续可靠性要求提高时，再迁移到 `noeviction`、AOF 和高可用 Redis。

## 12. 结果存储与安全

- 任务参数和结果使用 `QUEUE_ENCRYPTION_KEY` 做 AES-256-GCM 加密。
- HTML 先 gzip，再加密；小型 token、Cookie 和 headers 也统一加密。
- 未压缩结果最大 10MiB，超过限制时任务失败。
- result key TTL 为 60 秒，成功返回后立即删除。
- BullMQ completed job 只保留短期元数据，不复制完整结果，清理策略为 `age: 300` 秒、`count: 1000`。
- 失败任务元数据清理策略为 `age: 86400` 秒、`count: 10000`。
- 日志和 metrics 不包含 URL 全文、代理凭据、Cookie、token、HTML 或加密密钥。
- `CLIENT_KEY`、`AUTH_TOKEN` 和 `QUEUE_ENCRYPTION_KEY` 来自 Kubernetes Secret。

## 13. 配置契约

### 13.1 应用环境变量

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `PORT` | `3000` | HTTP 端口 |
| `REDIS_HOST` | 必填 | Helm 设置为 `172.31.60.188` |
| `REDIS_PORT` | `6379` | Redis 端口 |
| `REDIS_DB` | `5` | Redis DB |
| `QUEUE_PREFIX` | `cfcs` | BullMQ key prefix |
| `QUEUE_NAME` | `cf-clearance-scraper-v1` | 队列名 |
| `WORKER_CONCURRENCY` | `6` | 每 Pod Worker 并发 |
| `QUEUE_MAX_WAITING` | `100` | waiting 软上限 |
| `QUEUE_WAIT_TIMEOUT_MS` | `110000` | 最大排队时间 |
| `BROWSER_TIMEOUT_MS` | `60000` | 单次执行上限 |
| `REQUEST_DEADLINE_MS` | `175000` | HTTP 端到端截止时间 |
| `JOB_ATTEMPTS` | `2` | 最大执行次数 |
| `JOB_BACKOFF_MS` | `1000` | transient retry backoff |
| `RESULT_TTL_SECONDS` | `60` | 临时结果 TTL |
| `MAX_RESULT_BYTES` | `10485760` | 未压缩结果上限 |
| `RESULT_COMPRESSION` | `gzip` | 结果压缩方式 |
| `REDIS_MEMORY_REJECT_PERCENT` | `85` | 停止接收任务的内存水位 |
| `QUEUE_ENCRYPTION_KEY` | 必填 Secret | 32 字节 base64 密钥 |
| `CLIENT_KEY` | 可选 Secret | 保持现有客户端认证 |
| `AUTH_TOKEN` | 可选 Secret | 保持现有 body `authToken` 认证 |

现有浏览器启动变量 `BROWSER_HEADLESS`、`BROWSER_DISABLE_XVFB`、`BROWSER_IGNORE_ALL_FLAGS`、`BROWSER_RETRY_DELAY_MS`、`CHROME_PATH` 和 `CHROME_BIN` 继续使用。

### 13.2 不兼容的旧变量

以下变量不再读取：

- `browserLimit`；
- `timeOut`；
- `queueTimeout`；
- `authToken`；
- `clientKey`。

这里的 `authToken` 和 `clientKey` 指旧的环境变量名称；请求 JSON 中现有的 `authToken` 和 `clientKey` 字段保持不变。进程发现旧环境变量时直接启动失败并指出 `AUTH_TOKEN` 或 `CLIENT_KEY`，不做 fallback。应用不存在 local/distributed 模式开关。

### 13.3 配置校验

启动时必须验证：

- concurrency、数量、timeout、attempts 和大小限制为有限正整数；
- `REDIS_DB` 为 0 到 15 的整数，`REDIS_MEMORY_REJECT_PERCENT` 为 1 到 100；
- `QUEUE_WAIT_TIMEOUT_MS + BROWSER_TIMEOUT_MS < REQUEST_DEADLINE_MS`；
- `REQUEST_DEADLINE_MS < Ingress timeout`；
- Redis DB 在 standalone 模式下为 0 到 15；
- encryption key 解码后为 32 字节；
- queue name 不包含 BullMQ 保留的 `:` 分隔符；
- Redis producer 和 QueueEvents 可建立连接。

配置只在 Pod 启动时读取，不支持热更新。

## 14. Kubernetes 设计

### 14.1 Deployment

```yaml
deployment:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  terminationGracePeriodSeconds: 200

autoscaling:
  enabled: false

pdb:
  enabled: true
  maxUnavailable: 1
```

Pod 使用 hostname topology spread，`maxSkew: 1`，避免副本集中在同一个节点。第一阶段手动调整 replicas，不启用当前默认 CPU/内存 HPA。

### 14.2 容量和资源

```text
总浏览器并发 = replicas × WORKER_CONCURRENCY

3 × 6 = 18
5 × 6 = 30
```

初始资源保持：

- requests：500m CPU、1Gi memory；
- limits：2 CPU、2Gi memory；
- `/dev/shm`：1Gi memory-backed emptyDir。

并发从 20 降到 6 后必须重新压测。如果 6 并发仍接近 2Gi，优先继续降低 concurrency 或增加内存 limit，不能依赖 OOM restart 作为流控。

### 14.3 Service 和 Ingress

- 保持现有 ClusterIP Service 和单一内部域名；
- 不启用 sticky session；
- `proxy-read-timeout: "200"`；
- `proxy-send-timeout: "200"`；
- API body limit 保持满足现有请求结构。

Redis 已负责全局调度，因此 Ingress 不需要感知 Worker 负载。

## 15. 探针和生命周期

### 15.1 `/startupz`

仅在 Express、Redis Producer、QueueEvents、Worker 和 Chromium 全部初始化完成后返回 200。启动探针保留最多约 300 秒的启动窗口。

### 15.2 `/readyz`

以下条件全部满足时返回 200：

- 未进入 draining；
- Redis 和 QueueEvents 可用；
- Worker 未暂停；
- BrowserManager ready。

失败只让 Pod 从 Service Endpoint 移除，不触发容器重启。

### 15.3 `/livez`

只检查 Node 进程和事件循环是否能够响应。不把 Redis、浏览器或队列积压作为 liveness 条件，避免共享依赖故障引发所有 Pod 级联重启。

`/health` 可以保留为人工诊断摘要，但 Kubernetes 探针不再使用它。

### 15.4 SIGTERM

收到 SIGTERM 后按以下顺序执行：

1. 设置 `draining=true`，`/readyz` 返回 503；
2. 立即发起 HTTP server close，停止接收新连接；
3. Worker 保持领取任务，等待已经接收的 HTTP 请求完成，使这些请求已经入队的任务仍能开始执行；
4. HTTP 请求排空后暂停 Worker，不再领取新任务；
5. 等待已经发起的 HTTP server close 完成，并等待 active jobs 到各自 deadline；
6. 取消剩余任务并关闭 browser contexts；
7. 关闭 Chromium；
8. 关闭 QueueEvents、Queue、Worker 和 Redis 连接。

所有步骤共享同一个应用 shutdown deadline，并在 Kubernetes 的 200 秒 termination grace 内完成。任一步骤失败或超时都会被记录，但不会阻止后续清理步骤继续尝试；信号触发的 shutdown 超出总 deadline 后受控强制退出。

## 16. 可观测性

### 16.1 Metrics

全局队列 gauges：

- waiting jobs；
- oldest waiting age；
- delayed jobs；
- Redis memory ratio。

这些值在每个 Pod 上相同，PromQL 使用 `max()`，不能跨 Pod `sum()`。

Pod 本地 metrics：

- HTTP in-flight、requests total 和响应状态；
- Worker active；
- jobs started/completed/failed/stalled；
- browser contexts、browser reconnects；
- queue wait、execution 和 end-to-end duration histograms；
- result bytes 和 compression ratio；
- Redis connection errors 和 admission rejects。

Pod 本地 counters 和 gauges 使用 `sum by (pod)` 或跨 Pod `sum()`。

标签只允许低基数字段：`pod`、`mode`、`outcome`、`attempt`。禁止把 URL、requestId 或 jobId 放入 metric label。

### 16.2 日志

统一输出 JSON，并包含：

```text
requestId, jobId, mode, pod, attempt,
queueWaitMs, executionMs, totalMs, outcome
```

### 16.3 告警

- Redis memory 70% warning、80% critical；
- `evicted_keys` 增量大于 0；
- oldest waiting 超过 60 秒；
- waiting 持续增长 5 分钟；
- failed ratio 异常；
- stalled jobs 大于 0；
- browser ready workers 为 0；
- Pod OOM/restart；
- p95 end-to-end latency 接近 175 秒。

## 17. 测试策略

### 17.1 单元测试

- 新配置解析和 fail-fast；
- 旧变量触发启动失败；
- timeout budget 校验；
- 加密、解密、压缩和大小上限；
- retry 分类；
- HTTP 错误映射；
- AbortSignal 和幂等 context close；
- health/readiness/liveness 状态机。

### 17.2 Redis/BullMQ 集成测试

- 入队、竞争消费和结果返回；
- QueueEvents 跨进程唤醒；
- result TTL 和一次性删除；
- waiting timeout；
- max waiting 软上限；
- Worker crash 后 stalled recovery；
- Redis 断开后的 producer fail-fast 和 Worker reconnect；
- 客户端取消 waiting 和 active job。

### 17.3 多实例测试

启动至少 3 个应用实例，共享同一个测试 Redis：

- 请求进入实例 A、任务由实例 B 执行、结果由实例 A 返回；
- 每个实例最多执行 6 个任务；
- 总 active 不超过 `replicas × concurrency`；
- 任意实例停止后，其他实例继续消费。

### 17.4 Kubernetes 和负载测试

- RollingUpdate 期间持续发送同步请求；
- SIGTERM、缩容和 PDB；
- 3 Pods × 6 concurrency 的持续负载；
- 观察 CPU、RSS、Chromium 子进程内存和 `/dev/shm`；
- 至少 30 分钟无 OOM、无 context 泄漏、无持续增长的 waiting jobs。

外部 Cloudflare E2E 继续与默认单元测试分离。

## 18. 发布与回滚

### 18.1 发布顺序

1. 重构 JobProcessor 和 BrowserManager，移除 endpoint 对 globals 的直接依赖。
2. 引入 BullMQ、QueueAdapter、ResultStore、取消和 deadline。
3. 增加新探针、LifecycleManager、metrics 和日志。
4. 完成本地、多实例和负载验证。
5. 更新 GitOps Helm values：删除全部旧变量，写入新变量和 Secret 引用。
6. 将 Deployment 改为 3 replicas、RollingUpdate、200 秒 termination grace 和新 PDB。
7. 将 Ingress timeout 调整为 200 秒。
8. 使用 `cfcs:cf-clearance-scraper-v1:*` 在 DB 5 上发布。
9. 观察 Redis、队列、Pod 内存、失败率和延迟，再调整 replicas 或 concurrency。

新镜像和新 Helm 环境变量必须在同一次发布中生效。由于不存在旧变量 fallback，部署前必须渲染并验证 manifest。

### 18.2 回滚

- 回滚应用镜像和对应 Helm values；
- 版本化 queue name 避免旧版本误读新格式；
- 回滚期间尚未完成的新队列任务允许超时失败；
- result keys 由 60 秒 TTL 清理；
- BullMQ 元数据按 retention 策略清理；
- 调用方按已确认语义重试。

## 19. 后续阶段

固定 3 副本稳定后，可增加基于全局 waiting/active 的自动扩缩容。自动扩缩容不直接使用当前 Helm chart 默认的 CPU/内存 HPA，因为真正的容量信号是全局队列深度、最老等待时间和每 Pod Worker concurrency。

该阶段不属于本次第一阶段实现范围。

## 20. 验收标准

1. `replicas=3` 时产生 3 个 Ready Pod 和 3 个 Chromium。
2. 任意 API Pod 入队的任务可由另一 Pod 执行并同步返回。
3. 应用不存在本地直接执行或进程内请求队列路径。
4. 每 Pod active browser jobs 不超过 6，总容量不超过 18。
5. 参数、认证、429、503、504 和 500 行为符合错误契约。
6. 客户端中断能清理 waiting job，并能取消 active browser context。
7. Worker 崩溃后 job 能被其他 Pod 恢复；重复执行符合 at-least-once 预期。
8. Redis 不可用时快速返回 503，不发生本地回退。
9. RollingUpdate 不因 `Recreate` 产生全量中断。
10. SIGTERM 在 200 秒内完成排空或受控取消。
11. 3 × 6 持续压测至少 30 分钟无 OOM、无 context 泄漏。
12. metrics 和日志能按 requestId/jobId 追踪一次请求，但不泄露敏感数据。
13. 旧环境变量存在时应用明确失败启动。

## 21. 参考资料

- [BullMQ: Going to production](https://docs.bullmq.io/guide/going-to-production)
- [BullMQ: Stalled jobs](https://docs.bullmq.io/guide/jobs/stalled)
- [BullMQ Job.waitUntilFinished](https://api.docs.bullmq.io/classes/v1.Job.html#waitUntilFinished)
- [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Redis key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Kubernetes RollingUpdate](https://kubernetes.io/docs/tasks/run-application/update-deployment-rolling/)
- [Kubernetes probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)
- [Kubernetes PodDisruptionBudget](https://kubernetes.io/docs/tasks/run-application/configure-pdb/)
- [Ingress-NGINX annotations](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/annotations/)
