# 版本日志

版本化部署成功后，系统自动在“管理中心 → 版本日志管理”登记待审核草稿。
系统管理员按新增、优化、修复核对内容，预览后点击“确认发布”。所有在职登录用户均可从侧栏底部“帮助与更新 → 更新日志”查看（手机端从“我的”进入）。
可以提前人工编写草稿，但没有对应部署验证记录时，前后端都会阻止发布公告。

- 草稿仅当前工作身份为系统管理员的用户可读写，其他公司角色不可访问管理接口。
- 发布后内容不可修改，保留发布人、发布时间和审计记录；修正说明请另发新版本日志。
- “发布后提醒用户”控制更新日志入口的未读提示，不发送邮件或企业微信消息。
- 已读按账号持久化，仅确认当前打开页面中的日志；静默发布不会增加未读数。
- 相同版本号不能重复创建；多人编辑草稿时，过期修改会被拒绝，请关闭编辑器后重新打开最新草稿。
- 已验证日志的版本号绑定 Git commit，不能改号；标题、内容及提醒选项在发布前仍可编辑。
- 重复登记同一清单不增加草稿、不覆盖人工修改、不重复提醒；同版本换提交、同提交换版本或清单变更均拒绝。
- 旧公告与已读记录保留，不自动补造 Git 来源或上线日期。旧草稿需部署验证后才能公告。

## 部署

迁移 `0075_release_deployment` 在原日志表上增加来源提交、基线提交、清单摘要和部署验证时间。
自动草稿作者为空（系统动作），审核发布仍保留真实管理员身份；全过程记录审计。

在生产主机的干净、已提交工作区执行，Python 只需标准库，Docker Compose 须支持 `up --wait`。
服务器项目目录为 `/data/kap/repo`，脚本所有 Compose 命令显式使用 `-p kap`，不依赖目录名或 `COMPOSE_PROJECT_NAME`。
当前生产栈以外的环境不要直接执行；应先核对项目名和 Compose 配置，避免操作错误实例。
以下值是示例，须替换为真实版本号、上次部署 commit 和生产 HTTPS 入口：

```sh
# 只读预览：不构建、不部署、不写数据库
python scripts/deploy_release.py --version 1.2.0 --previous <previous-commit>

# 完成数据库备份及发布审批后，才执行部署
python scripts/deploy_release.py --version 1.2.0 --previous <previous-commit> --origin https://kap.example.com --backup-confirmed --apply

# 已上线但登记时网络失败：仅重新检查当前镜像并登记，不重新构建/迁移
python scripts/deploy_release.py --origin https://kap.example.com --sync-only --apply
```

首次从没有发布身份接口的旧版本迁入时，查实上次上线提交，并显式追加 `--bootstrap-baseline`。
此参数只允许旧入口返回 404 或空身份，不跳过网络故障、认证错误或已有身份不匹配。
无法核实基线时先补发布记录，不随意选择提交，不把历史日志直接认定为已验证部署。

入口按顺序为九个服务构建镜像（`migrate、backend、worker、ocr_worker、parse_worker、notification_worker、ai_worker、beat、frontend`）、启动数据库/Redis、迁移、只读身份冲突预检、更新八个应用服务并等待健康。构建和更新复用同一服务清单，包括 OCR、解析对账、通知和 AI 独立消费者。

启用 `CELERY_AI_QUEUE=ai_workspace` 前，确认 `ai_worker` 可以消费该队列。默认额外预留 0.5 CPU 和 1 GiB 内存。自管编排未部署该消费者时保留变量未设置，执行任务继续走普通队列。切换与回退顺序见[生产部署手册](../docs/deployment/PRODUCTION_DEPLOYMENT_RUNBOOK.md)。
然后在后端容器中通过指定的生产 HTTPS 入口检查：前端静态身份、后端身份、ready、production_ready 与 blockers。
版本或 commit 不一致、探测失败、发生重定向、配置非生产就绪时均不登记。验证时间是本次探测通过时间，不冒充历史上线时间。
宿主机必须串行执行发布；构建期间禁止修改工作区。失败不自动回滚数据库或服务，应按生产回滚手册处理。
这不是业务全功能验收：发布前仍须按 live smoke 清单核对业务功能。

### 文件权限与备份

- 后端镜像只对复制进去的应用代码和迁移文件设置目录 `0755`、文件 `0644`，继续使用非 root 的 `appuser`。Nginx 配置显式设置 `0644`；不修改宿主机 `.env`、备份或数据卷。
- 即使 Git 在 `umask 077` 下产生 `0600` 源码和 `0700` 目录，镜像运行账号也能读取代码。CI 使用这种受限权限的临时构建上下文，验证非 root 导入、迁移文件读取及 `nginx -t`。
- 备份的 `umask 077` 应限定在备份子 Shell 内，不要让它影响后续 Git 拉取。备份目录应由执行账号可写，放在仓库外；例如 `$HOME/kap-release-backups`，目录 `0700`、备份 `0600`。
- `--backup-confirmed` 只是人工确认，不会自动备份。部署前须确认导出命令成功、文件非空并能通过 `pg_restore --list`；归档可读不能替代完整恢复演练。

发布清单经构建参数写入镜像，包含版本、提交、基线和待审说明，不含凭证或原始提交正文。
前端只暴露版本/commit，后端从同一清单取运行版本，覆盖旧 `APP_VERSION`；日志页、运维接口和 FastAPI 元信息共用此值。
本地或普通 CI 构建未提供清单时保留 `APP_VERSION` 兼容，但不能验证部署或发布新公告。
**仅执行旧的 `docker compose up` 不会自动补日志；正式发布应使用上述入口。**

自动汇总读取基线到 HEAD 新增的 `release-notes/*.json`，格式见该目录 README。
没有说明片段时仅生成“待审核补充”占位内容，不把技术提交正文、路径或内部信息直接公示，也不调用外部模型。
管理员必须审核摘要是否覆盖实际变更；Git 记录本身不能证明业务功能或生产发布时间。

回退到没有独立解析队列的旧版前，先暂停 beat、等待 `parse` 的排队和执行中任务排空，再停止 `parse_worker` 并恢复旧服务；不要遗留无人消费的队列。优先回滚应用镜像并保留新增数据库字段。已有系统自动草稿时，0075 的结构降级会主动拒绝，避免伪造作者或删除数据。
0074 的降级会删除日志及已读记录，不应作为普通应用回滚步骤。

## 验证

- `python -m pytest tests/test_release_notes.py tests/test_release_deployment.py tests/test_release_script.py tests/test_migration_0074.py tests/test_migration_0075.py`（在 backend 下）
- `npx vitest run src/pages/ReleaseNotes.test.tsx`
- `npm run test:ui:release-notes`：真实浏览器配合隔离接口数据，检查用户查看、管理员编辑/预览/发布、无权、失败重试和空态，覆盖 1440、1024、390、360 像素宽度。

浏览器截图保存在系统临时目录 `kap-ui-qa/release-notes`，不纳入仓库。
