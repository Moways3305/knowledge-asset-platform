# 生产部署 Runbook

> 适用范围：把本仓库的 AI 知识资产平台从「代码 + 镜像」安全部署到一个**已具备真实域名 / TLS / 密钥注入**的运行环境，并完成上线前最小验证。
>
> **本文是仓库内的可执行部署手册；公网上线本身仍需运维执行。** 真实域名、TLS 证书申请、DNS、云密钥注入、对象存储开通、镜像推送、云监控接入是实际运维动作，需在你的目标环境按本手册执行。
>
> 配套文档：
> - 安全配置清单 → [`PRODUCTION_SECRET_CHECKLIST.md`](./PRODUCTION_SECRET_CHECKLIST.md)（只列项名，不列值）
> - Live smoke 清单 → [`LIVE_SMOKE_CHECKLIST.md`](./LIVE_SMOKE_CHECKLIST.md)
> - 安全与运维背景 → `backend/README.md`、根 `README.md`

---

## 0. 安全红线（每一步都适用）

- **绝不**在聊天 / 完成报告 / CI log / 截图中打印完整 `.env` 内容或 `docker compose config` 的完整输出（后者会展开 `env_file` 把真实密钥明文展开）。
- 验证配置时只允许出现：配置项名、provider 名、布尔 / 枚举状态、安全 endpoint 路径、占位符（如 `<prod-url>`、`<image-tag>`）。
- **绝不**输出：真实 secret / token / cookie / session token / OAuth state / CSRF token、`DATABASE_URL` / `REDIS_URL` / broker URL、对象存储签名 URL、WeKnora kb/doc/model id、原文 / chunk / 业务文件名。
- 需要看 compose 结构时，用 `docker compose config --services` / `--volumes`（只列名）或对 `docker-compose.yml` 做定向 `Select-String`，**不要**跑会展开 env 的完整 `docker compose config`。

---

## 1. 上线前准备（Pre-flight）

### 1.1 版本一致性

- [ ] 确认要部署的 **git commit**：`git rev-parse HEAD`（记录到发布单）。
- [ ] 确认镜像 **tag** 与该 commit 对应；`backend` / `worker` / `ocr_worker` / `parse_worker` / `notification_worker` / `ai_worker` / `beat` / `migrate` / `frontend` 九个角色**必须来自同一代码版本**。
  - 本仓库 `backend` / `worker` / `ocr_worker` / `parse_worker` / `notification_worker` / `ai_worker` / `beat` / `migrate` 共用 `./backend` 镜像（compose 中同一 `build: ./backend`，仅 `command` 不同）；`frontend` 用 `Dockerfile.frontend` 多阶段构建。
  - 因此「同版本」= 用同一次 `docker compose build`（或同一 commit 的 CI 构建）产出的镜像，不要混用旧镜像。
- [ ] 确认 **migration head** 与该 commit 一致：迁移文件在 `backend/alembic/versions/`，使用 `alembic heads` 核对该提交的迁移图 head，不按文件名或修改时间猜测（部署时由 `migrate` 服务执行 `alembic upgrade head`）。

### 1.2 运行模式

- [ ] `CELERY_TASK_ALWAYS_EAGER=false`（生产必须接真实 worker；eager 会让长作业阻塞请求、丢异步语义）。`APP_ENV=prod` 下若仍为 `true`，`/health/config.production_blockers` 会报 `CELERY_TASK_ALWAYS_EAGER`。
- [ ] **worker、ocr_worker、parse_worker、notification_worker、ai_worker 与 beat 必须真实运行**（不是只起 backend）：
  - `worker`：文本入库与内容生成 / 事件投递 / 心跳 / 归档扫描 / 升格推荐，并兼容升级前已入 default 的历史通知；
  - `ocr_worker`：消费独立 `ocr` 队列，执行 Office/PDF/图片等重型解析与 OCR；
  - `parse_worker`：单进程消费独立 `parse` 队列，只负责 WeKnora 解析对账；无需上传文件卷，健康检查须指向自身。与普通和通知 worker 合计默认 1 CPU / 4GiB；
  - `notification_worker`：单进程、预取 1 条，只消费 `notifications`，无需上传文件卷，健康检查指向自身。普通 worker 默认 0.5 CPU / 3GiB，解析和通知各 0.25 CPU / 512MiB；已有 `INGEST_WORKER_MEMORY_LIMIT` 覆盖需同步重算；
  - `ai_worker` 单进程消费 `ai_workspace`，预取 1 条，执行定时和恢复的 AI 任务。默认另占 0.5 CPU 和 1 GiB 内存。普通 worker 负责扫描和投递任务 ID。
  - `beat`：上述作业的定时调度。
- [ ] `APP_ENV=prod`（启用 prod 守卫：cookie 强制 Secure、blockers 仅在 prod 评估）。

### 1.3 共享存储

- [ ] 确认 backend、worker、ocr_worker 和 ai_worker 共享同一份上传存储，统一使用 `STORAGE_ROOT=/data/uploads`。AI 消费者通过 `upload_storage:/data/uploads:ro` 只读挂载，以便在校验调用人原文权限后读取当前版本。
  - 安全验证（不展开 env）：
    ```powershell
    Select-String -Path docker-compose.yml -Pattern 'upload_storage:/data/uploads'   # 应覆盖四个服务，ai_worker 末尾有 :ro
    Select-String -Path docker-compose.yml -Pattern 'STORAGE_ROOT:\s*/data/uploads'
    ```
- [ ] 当前实现为 `LocalFileStorage` 与共享持久卷。须备份上传卷并验证恢复；仓库尚无 S3 / OSS / MinIO 存储适配，不能仅配置凭证直接切换。存储引用与路径保持 server-only。
- [ ] WorkBuddy Connector 生产制品使用
  [`docker-compose.prod.yml`](../../docker-compose.prod.yml) 将宿主机
  `/data/kap/workbuddy-connectors` 只读挂载到 `backend`；`worker`、`ocr_worker`、`beat`、`frontend`、
  `postgres`、`redis` 不得访问。下载、校验、原子切换、回滚和双身份烟测见
  [`WORKBUDDY_CONNECTOR_RELEASE.md`](./WORKBUDDY_CONNECTOR_RELEASE.md)。
- [ ] WorkBuddy 远程 MCP 默认入口为生产 HTTPS 精确路径 `/mcp`；检查短期凭证、代理限制、
  实际客户端验证与回滚步骤见 [`WORKBUDDY_REMOTE_MCP.md`](./WORKBUDDY_REMOTE_MCP.md)。

### 1.4 外部依赖连通性（按启用情况）

逐项确认网络可达 + 凭证已注入（**只确认连通与项名，不打印值**）：

- [ ] 数据库（PostgreSQL，async 驱动）
- [ ] Redis（Celery broker / result backend）
- [ ] WeKnora 知识底座（启用时）
- [ ] 外部 LLM provider（启用时）
- [ ] 企业微信 OAuth / 通知（启用时）
- [ ] ONLYOFFICE Document Server（启用时）
- [ ] 反向代理 / TLS 终止层

详细项名与「缺失症状」见 [`PRODUCTION_SECRET_CHECKLIST.md`](./PRODUCTION_SECRET_CHECKLIST.md)。

---

## 2. 部署顺序（Deploy）

> 顺序要点：**先迁移、再起服务、最后放流量并验证**。迁移只在一处执行，避免多副本并发迁移。

正式发布使用 [`scripts/deploy_release.py`](../../scripts/deploy_release.py) 统一入口，
按 [`deploy/RELEASE_NOTES.md`](../../deploy/RELEASE_NOTES.md) 先预览清单、确认备份，再执行部署。
它覆盖以下构建、迁移、启动与基础探测步骤，并在前后端版本核对成功后自动登记待审核日志。
管理员人工确认公告、业务 live smoke 和宿主机代理配置仍须完成；以下步骤保留作运行说明与故障诊断，不应另起一套并行部署。

1. **拉取 / 构建镜像**
   - 本仓库 CI 验证镜像构建，不自动发布生产镜像。若使用另行维护的 registry 流程，按部署清单拉取固定镜像并核对九个角色同一代码版本。
   - 单机自建：`docker compose build`。
2. **备份数据库**（迁移前必做）
   - 执行你环境的 PG 备份（如 `pg_dump`）。**备份产物含业务数据，按密级存放，不入仓库 / 不贴日志。**
   - 记录备份位置与时间到发布单。
3. **运行 migration**
   - **移除微盘扫描的版本**：切换前停止旧版本扫描生产者并等待正在执行的旧扫描结束，再替换相关 worker。新版本不提供扫描 API/客户端；已入队的 `wecom.drive_scan` 仅结束对应历史运行记录，不再访问微盘或导入文件。保留历史扫描表、审计及已创建资料，不删除企业微信侧空间或文件。
   - **启用 AI 独立队列时**，暂停 beat 并等旧版 AI 调度结束。仓库 Compose 已配置 `CELERY_AI_QUEUE=ai_workspace`。先确认 `ai_worker` 的定向健康检查通过并已订阅此队列，再恢复调度。自管编排在接入消费者前保持变量未设置，继续使用普通队列。验证一次定时任务完成，并确认执行期间普通 worker 的心跳仍更新。
   - **回退 AI 独立队列时**，暂停 beat 和新任务投递，等待 `ai_workspace` 队列、执行中、已预取及未确认消息排空。恢复普通队列路由后再移除 AI 消费者并启动 beat。保留数据库与 broker 中的任务。
   - **启用通知独立队列时**：先暂停 beat，等待并排空旧 default 队列中的通知任务，再停止旧普通 worker；新普通 worker 仍可处理已入 default 的历史消息，停止宽限为 150 秒。启动通知消费者并确认其定向健康检查、队列订阅正常后，再启动新版 beat。不得仅修改生产者路由而漏启消费者。
   - **回退通知队列隔离时**：先暂停 beat，排空 notifications 队列并等待当前任务完成，再停止通知消费者，最后恢复旧路由和 beat。排空检查同时覆盖队列长度、active/reserved 和 broker 未确认消息，不能只看 LLEN。若消费者已异常退出，保留 broker 与数据库及兼容消费者，等待租约恢复、未确认消息按原 Redis 可见性超时回投并完成确认后，再移除通知消费者；不能删队列或提前停止唯一消费者。
   - **升级至 `0084_notification_delivery_lease` 或回退时**：先暂停 beat，等待旧 worker 中正在执行的 `notifications.dispatch_pending` 结束，再停止旧普通 worker、执行迁移并启动同版本消费者；不要让未使用租约的旧通知代码与新代码混跑。回退也需先排空新通知任务，再删除新增租约字段。保留数据库和 broker，不清空待发通知。
   - **升级至 `0085_governance_scan_batches`**：暂停 beat，等待旧 `lifecycle.archive_scan` 完成并停止旧普通 worker，再迁移、启动同版本普通 worker 和 beat；旧扫描代码不会遵守新批次行锁，不可混跑。每日仍开启一次归档预警/到期复核周期，每条任务最多各处理 50 份候选资料，资产间检查 2 秒批次预算（不是单条 SQL 的硬超时）。批次提交后释放连接并重新入队；每分钟的 resume 调度只续跑未完成周期，不另开周期。被其他事务锁住的资产保持待处理，不会被游标跳过。进度与事件同事务保存，新增扫描时间戳不会改变资料的 updated_at、复核基线或治理状态。回退时先暂停 beat，待周期完成并排空普通队列中的扫描续跑消息，再停止普通 worker、回退迁移及代码；不要让含 resume_only 参数的新消息交给旧消费者。无需清除业务事件或待发通知。
   - **升级至 `0086_reuse_scan_batches`**：暂停 beat，等待旧 `reuse.upgrade_scan` 完成并停止旧普通 worker，再迁移并启动同版本 worker/beat；旧扫描不遵守新行锁，不能混跑。迁移新增引用资产索引、审计查询索引和复用扫描进度列，需预留建索引时间。每日仍扫描一次，每条任务最多聚合 50 份非删除资产，资产间检查 2 秒预算（不限制单条 SQL 耗时）；引用与调用晚于本周期截止时间的记录留待下一周期。阈值仍按引用条数或不同项目数计算，仅通知人工审核，不自动升格。使用时间、审计、通知事件与进度同事务保存，不改变内容更新时间和复核基线。每分钟 resume 仅恢复未完成复用周期，独立于归档/复核周期。回退先暂停 beat、完成周期并排空含 `resume_only` 的续跑消息，再停止普通 worker，回退迁移及代码；不删除历史审计、通知或引用。
   - **升级至 `0088_outbox_consumption`**：暂停 beat 和业务写入入口，等待旧普通 worker 中 `domain_events.dispatch_pending` 全部结束并停止旧消费者，再迁移、启动同版本 worker/beat 并恢复入口；旧消费者不校验领取令牌，禁止新旧协议同时消费。每个事件按当前有效身份每页最多展开 50 位收件人，通知、UUID 游标和事件状态同事务提交；每条消息最多 100 页，页间检查 2 秒预算，单页 5 秒超时回滚。分页事件回到就绪队尾，成功页不消耗后续页的失败重试额度；丢失续跑消息由原 15 秒 beat 恢复。领取租约 300 秒，旧领取者无权回写新领取结果；耗尽 8 次尝试的遗失任务转为可见失败。收件人按每页处理时的当前资格确定；已越过游标后才新增的资格不追溯补发，通知读取与外发仍校验当前权限。回退前暂停新的业务事件生产及 beat，保留新版消费者直至所有带 `recipient_cursor` 的非 completed 事件处理完成（包括失败项修复重试），再排空消费者并回退代码/迁移；迁移会拒绝删除未完成分页进度。事件、业务决定及已生成通知均保留，不得靠清空游标或删除事件绕过回退检查。
   - **升级至 `0087_original_access_scan`**：暂停 beat，等待旧 `access.auto_approve_timed_out` 完成并停止旧普通 worker，再迁移并启动同版本 worker/beat。迁移只新增待审批申请的时间/ID 索引；扫描游标使用既有 `governance_scan_runs` 表。原 30 分钟调度开启一次有限遍历，单条消息最多检查 100 条申请、申请之间检查 2 秒预算（不是 SQL 硬超时），逐条原子提交审批结果与游标，每分钟仅续跑未结束周期。被跳过、遇锁或处理失败的申请继续保持 pending，留给人工审批并在下一次 30 分钟周期复查；本轮继续处理后续申请，不重复卡在最早 100 条。每次决定均刷新并保护当前权限规则、申请人角色和资产状态，禁用超时规则立即停止后续自动决定；不改变机密等级、原文授权边界或人工审批权限。进程丢失时，未提交的授权/审计/通知事件和游标一起回滚，已提交决定不会重复。回退先暂停 beat、完成当前周期并排空含 `resume_only` 的续跑消息，再停止普通 worker、回退迁移和代码；只删除本扫描运行进度，保留申请、授权、审计及通知事实。
   - 通知发送期间不持有数据库连接。每条最多尝试 3 次，失败至少间隔 120 秒；异常退出留下的领取租约在 120 秒后由后续派发回收，派发仍按原 2 分钟周期触发。这不是恢复时间上限。超时或已发送但结果未落库时可能再次发送，系统不承诺外部消息 exactly-once；`delivery_outcome_unknown` 表示该边界。关闭企微通知开关时，两类通知均保留待发状态，不消耗尝试次数。
   - 本仓库由一次性 `migrate` 服务执行 `python -m alembic upgrade head`；`backend` / `worker` / `ocr_worker` / `parse_worker` / `notification_worker` / `ai_worker` / `beat` 依赖其 `service_completed_successfully` 才启动。
   - 不要手动在多个副本各自 `alembic upgrade`。
4. **从缺少完整授权摘要的历史版本升级时，按需回填 L3/L4 摘要**
   - 这是历史迁移修复，不是每次发布必做步骤；已完成的部署先 dry-run 核对，不反复无条件写入。
   - 先 dry-run；输出只有计数与前后长度，不含资产 ID、普通摘要或脱敏摘要正文：
     ```powershell
     docker compose run --rm backend python -m app.commands.backfill_authorized_summaries
     ```
   - 核对 `pending`（缺少普通详细摘要、不能伪造）与 `regenerated` 后显式应用：
     ```powershell
     docker compose run --rm backend python -m app.commands.backfill_authorized_summaries --apply
     ```
   - 再执行一次 `--apply` 验证幂等；`regenerated`、`created_rows`、`updated_rows`、
     `cleared_pending_markers` 应全部为 `0`。`pending` 可非零，需后续补齐源摘要再重跑。
   - 本回填只更新当前版本摘要行/安全待处理标记，不删除资产，不触发重索引、重新入库或
     WeKnora 调用。异常时停止放流量并从本节第 2 步数据库备份恢复相关摘要数据。

5. **启动服务**：`backend` → `worker` / `ocr_worker` / `parse_worker` / `notification_worker` / `ai_worker` → `beat` → `frontend`（compose `depends_on` 已编排：postgres/redis healthy → migrate 完成 → backend/worker/ocr_worker/parse_worker/notification_worker/ai_worker/beat → frontend）。
   ```powershell
   docker compose up -d
   ```
6. **执行 health / ready / config**（见 §4.1）。
7. **执行 live smoke**（见 [`LIVE_SMOKE_CHECKLIST.md`](./LIVE_SMOKE_CHECKLIST.md)）。
8. **观察日志与关键审计事件**：
   - worker / ocr_worker / parse_worker / notification_worker / ai_worker 是否消费各自队列、beat 是否正常调度（无堆积、无反复重启）；
   - 关键审计 action 是否正常落库：`login.success` / `login.failed`、`ingest.ai_extracted` / `ingest.failed`、`access.original_*`、`auth.*`（系统安全事件）；
   - 审计与日志**不应**出现 raw email / password / token / cookie / 原始 IP / WeKnora id / 原文。

---

## 3. 域名与 TLS

- **入口拓扑**：生产用户入口 = `frontend` 服务（nginx 静态托管 `dist/` + **同源反代**后端）。前端 bundle 用同源相对路径，不烙后端内网 URL。
  - nginx 反代（server 块 `deploy/nginx.conf.template`，http 级配置 `deploy/nginx-main.conf`）：`/api/v1/`、`/health`（覆盖 `/health/ready`、`/health/config`）、`/admin/ops/` → `backend:8000`（Docker DNS）；其余路径 SPA fallback 到 `index.html`。`nginx.conf.template` 在容器启动时由 nginx 镜像 envsubst 机制渲染（替换 `${ONLYOFFICE_ORIGIN}`）。
  - backend 宿主端口（compose 本地映射 `127.0.0.1:8001`）**仅供调试**，生产正式访问不走它，可在生产移除该映射。本地 compose 前端入口为 `http://<host>:18080/`。
- **TLS 终止位置**：在 `frontend` nginx 之前（或之上）放置真实 HTTPS/TLS 终止（云 LB / 反代 / Ingress）。本仓库前端 nginx 以**非 root** 用户监听 `8080`（compose 映射 `18080:8080`），TLS 由前置层负责。
- **宿主机 Nginx 只由仓库管理上传端点 snippet，绝不接管完整站点**：现有 server block 继续负责 TLS/Certbot、企业微信校验文件、ONLYOFFICE（生产实际转发 `127.0.0.1:8443`）和 KAP 默认入口（`location /` 转发 `127.0.0.1:18080`）。[`deploy/nginx-host-upload-rules.conf`](../../deploy/nginx-host-upload-rules.conf) 仅包含两个上传 location 的 `110m / 120s` 覆盖；[`deploy/install-host-nginx.sh`](../../deploy/install-host-nginx.sh) 只允许显式模式：
  ```sh
  # 1. 只读识别现有 KAP server_name、唯一 location / 和 include 状态
  sudo env KAP_SERVER_NAME=kap.example.com \
    KAP_NGINX_SITE_PATH=/etc/nginx/sites-available/kap \
    sh ./deploy/install-host-nginx.sh --check

  # 2. 经变更审批后，安装/更新 snippet 并仅向目标 server 插入一行 include
  sudo env KAP_SERVER_NAME=kap.example.com \
    KAP_NGINX_SITE_PATH=/etc/nginx/sites-available/kap \
    sh ./deploy/install-host-nginx.sh --install

  # 3. 只读运行 nginx -t 并展示实际受管片段
  sudo env KAP_SERVER_NAME=kap.example.com \
    KAP_NGINX_SITE_PATH=/etc/nginx/sites-available/kap \
    sh ./deploy/install-host-nginx.sh --verify
  ```
  默认 snippet 位置为 `/etc/nginx/snippets/kap-upload-rules.conf`。脚本只接受能唯一定位目标 `server_name` 且其中恰有一个 `location /` 的现有站点；歧义时会退出并打印人工插入 include 的准确步骤。`--check` 和 `--verify` 不写文件；没有明确 `--install` 时不会改变宿主机。安装重复执行不会重复 location；`nginx -t` 或 reload 失败会同时恢复旧站点文本与旧 snippet。站点其余路径应继续保持既有 `1m` 默认边界，ONLYOFFICE、TLS 和校验规则必须在安装前后逐项 diff 确认未变。
- **`APP_ENV=prod` 下 cookie `Secure=True` 的依赖（关键）**：
  - prod 时会话 cookie 与 OAuth state cookie 被**强制** `Secure`（`session_cookie_secure()`），即使显式注入 `SESSION_COOKIE_SECURE=false` 运行时也不退让（且会在 `/health/config` 报 blocker）。
  - **后果**：纯 HTTP 入口下浏览器不会回送 Secure cookie → 登录后会话不生效。**生产必须经真实 HTTPS 访问。**
- **反代需保留转发头**：前置反代与 `frontend` nginx 都要透传 `X-Forwarded-For` / `X-Forwarded-Proto` / `Host`（`deploy/nginx.conf.template` 已设 server 级 `proxy_set_header`）。`X-Forwarded-Proto` 对「识别请求为 HTTPS」很重要；trace header `X-Trace-Id` 也应透传以保链路可观测。
- **企微可信回调域名 / OAuth callback URL**：
  - 在企业微信后台把生产域名加入应用的**可信回调域名**；
  - `WECOM_REDIRECT_URI` 必须指向生产 callback（后端 `GET /api/v1/auth/wecom/callback`，经反代同源），与企微后台登记一致；
  - callback 为 GET（安全方法），不受 CSRF 中间件拦截，但 OAuth state 校验语义不变。

---

## 4. 上线验证

### 4.1 健康 / 就绪 / 配置探针

```powershell
# 活性
Invoke-WebRequest <prod-url>/health
# 就绪（DB；async 模式下 Redis）
Invoke-WebRequest <prod-url>/health/ready
# 安全配置诊断（只回布尔 / provider 名 / 缺失项名 / production_ready/blockers/warnings，无值）
Invoke-WebRequest <prod-url>/health/config
```

- `/health/ready` 非 200（503）→ DB 或 Redis 未就绪，先排依赖，不要放流量。
- `/health/config` 的 `production_ready=true` 仅表示「`APP_ENV=prod` 且无代码级硬阻断项」；它**不**代表业务 smoke 已通过。

### 4.2 安全烟测脚本

```powershell
python scripts/production_smoke.py --base-url <prod-url> --expect-prod-ready --json
```

- 纯标准库、只读探活：`/health`、`/health/ready`、`/health/config`（白名单字段）、前端入口 `/`、未登录 `/admin/ops/summary`（期望 401/403）。
- 输出只含端点名 / HTTP status / 安全摘要，**不打印**响应正文 / cookie / 密钥 / 连接串。
- exit code：health 或 ready 不通过 → 非 0；`--expect-prod-ready`（= `--fail-on-production-blockers`）且存在 blockers → 非 0。
- 完整 live smoke（鉴权 / CSRF / 上传 / 索引 / 搜索 / 权限边界 / WeCom / ONLYOFFICE）→ 见 [`LIVE_SMOKE_CHECKLIST.md`](./LIVE_SMOKE_CHECKLIST.md)。

---

## 5. 回滚与排障（Rollback & Troubleshooting）

> 通用回滚：保留上一个可用 `<image-tag>` 与数据库备份；新版本验证失败时，先停止放流量，按需回退镜像 tag，必要时从备份恢复 DB（迁移不可逆时尤其重要）。

| 症状 | 首查 | 处置 / 回滚 |
|---|---|---|
| **migration 失败** | `migrate` 服务日志（不贴含连接串的整段，截关键错误行）；确认 DB 可达、目标 head 正确 | 修复后重跑 `migrate`；若已部分应用且不可逆，从部署步骤第 2 步的备份恢复后再上新版本；backend/worker/ocr_worker/parse_worker/notification_worker/ai_worker/beat 因依赖 migrate 不会带半迁移库启动 |
| **backend 起不来** | backend 日志、`/health` 是否 200、`depends_on`（postgres/redis healthy、migrate 完成） | 修依赖或配置；确认 `DATABASE_URL` / `REDIS_URL` 项已注入（**不打印值**）；必要时回退镜像 tag |
| **worker / ocr_worker / parse_worker / notification_worker / ai_worker / beat 不处理任务** | 对应消费者是否运行并订阅正确队列、是否连到 broker、`CELERY_TASK_ALWAYS_EAGER` 是否误为 true、`/admin/ops/indexing` 是否堆积 | 确保 `false` 且五个消费者与 beat 在跑；与 backend 使用同一 Redis，worker/ocr_worker/ai_worker 还需共享上传存储；解析子进程异常后允许 120 秒租约到期并等待后续定时扫描，勿清空 broker |
| **`/health/config` 有 blocker** | 读 `production_blockers` 项名 | 按 [`PRODUCTION_SECRET_CHECKLIST.md`](./PRODUCTION_SECRET_CHECKLIST.md) 补对应项（只注入值、不打印值）后重启相关服务 |
| **CSRF 403** | 是否 cookie 会话下的 unsafe 请求缺 `X-CSRF-Token`；前端是否先取 `GET /api/v1/auth/csrf`；prod 是否配 `CSRF_TOKEN_SECRET` | 确认前端自动取/附带 token；确认反代未吞掉 `X-CSRF-Token` 头；补 `CSRF_TOKEN_SECRET` |
| **Secure cookie 在 HTTP 环境无法登录** | 入口是否真 HTTPS、`X-Forwarded-Proto` 是否透传 | 走真实 HTTPS 入口；prod 下不要试图关 Secure（运行时强制）；修反代转发头 |
| **WeCom OAuth callback 失败** | 企微可信回调域名、`WECOM_REDIRECT_URI` 是否与登记一致、state 是否有效、成员有效性（失效成员 fail-closed） | 对齐回调域名 / redirect uri；成员被禁用/删除/未激活时是设计内 fail-closed（不建会话）；上游故障 fail-closed 不误改状态 |
| **WeKnora indexing / parse 失败** | `/admin/ops/indexing`（安全状态）、confirm 后 `index_status`、worker 日志 | WeKnora 未配 → `production_warnings: WEKNORA_NOT_CONFIGURED`，检索降级；启用但未在模型配置中心配置平台默认 embedding（blocker `WEKNORA_DEFAULT_EMBEDDING_MODEL`）/ 缺 `WEKNORA_MODEL_REF_SECRET` → blocker，补项（PBC-38：`WEKNORA_EMBEDDING_MODEL_ID` 已 deprecated，不再是 blocker）；解析失败资产可在 ops 面板发起 retry-index / reparse |
| **ONLYOFFICE 打不开** | `ONLYOFFICE_ENABLED`、`ONLYOFFICE_DOCUMENT_SERVER_URL`、`ONLYOFFICE_JWT_SECRET`、Document Server 可达 | 启用则三项齐全（缺 URL/JWT 为 prod blocker）；Document Server 通常强制 JWT，未签名 config 会被拒；未配置时安全降级、不泄露原文 URL |
| **frontend 反代 404/502** | nginx 是否解析到 `backend`、backend 是否 healthy、`location` 是否覆盖目标路径 | 502 多为 backend 未就绪（nginx 用变量 `proxy_pass` + resolver 容忍启动期）；404 多为路径未走 `/api/v1//health//admin/ops` 而落到 SPA fallback；确认前置反代把 `/api/v1/` 等转给 frontend |

---

## 6. 仍需真实运维执行

本仓库提供部署 runbook + 安全配置清单 + live smoke 清单 + 无密钥 smoke 脚本。以下仍是真实运维动作，需在目标环境执行：

- 真实公网域名、DNS 记录；
- TLS 证书申请 / 续期、HTTPS 终止层；
- 云密钥注入（WeKnora / LLM / 企微 / ONLYOFFICE / DB / Redis）；
- 上传持久卷备份、恢复演练和容量监控；对象存储替换需另行实现适配；
- 镜像推送到生产 registry；
- 云监控 / 告警 / 日志后端接入。

**当前交付边界**：OCR/重型解析、管理员会话查询与撤销、人员密码设置、历史正文回填已实现，分别按对应运行手册执行。K8s / Helm / Terraform、用户自助 MFA / 找回密码、个人多设备管理、结构保持式文件重写、本地 LLM 脱敏、对象存储适配及历史资产自动全量重索引不属于本手册提供的能力。
