# Q站单店版 Cloudflare 部署

GitHub 保存源码，运行时只依赖 Cloudflare。阿里云子域名通过 CNAME 接入 Pages，Pages 使用服务绑定把请求交给 Worker，再由 SQLite Durable Object 处理业务、分块文件及定时任务。本机可以关机。不要将域名直接指向 workers.dev。两套环境拥有不同的访问凭证、店主、数据库及备份密钥。

| 环境 | 入口 | 保护措施 |
|---|---|---|
| 隔离测试 | qzhan-spinor-stage | 预发布访问令牌，真人验证页单独限时开放 |
| 正式店铺 | qzhan-spinor | 仅通过 Pages 服务绑定和网关凭证开放业务请求 |
| Pages | qzhan-spinor.pages.dev | 预览密钥限制访问，ai.spinor4d.com 是唯一接受的公开域名 |

Pages 拦截双下划线管理路径，移除外部传入的访问凭证。Worker 校验入口并重写客户端 IP。浏览器不持有内部转发令牌。仅公开根路径和 API 所需的业务数据，原店主密钥、测试订单和模拟商品不进入正式店。

## 构建和验收

使用 Node 24、npm、Python 3.10+ 和 Bun 1.4.4。先在根目录安装依赖并构建原版 server 与 web。在本机独立发行目录 dist 下，server 链接到 ../server，public 链接到 ../web/dist，start.ts 取自 docker/start.ts，监听地址限定为 127.0.0.1。dist/data 是现有本机店铺，仅提取公开设置、启用的微信联系方式、微信和支付宝收款方式及三张图片。

在 cloud 目录首次运行 npm ci、python3 seed.py、python3 prepare.py 和 node vault-key.mjs。seed.py 在独立目录用原版程序生成空店、密钥和初始化库，拒绝覆盖。正式环境单独执行 python3 live-config.py。dist、.dev.vars、.wrangler 只供本机使用，禁止发布。保持一份独立的安全密钥备份，丢失密钥将无法解密卡密或恢复加密备份。

```sh
npm test
node vault-test.mjs
bun read-test.ts
bun test --cwd ../server src/jobs tests/wechat-qr.test.ts tests/gateway-confirm.test.ts tests/fake-notify-guards.test.ts tests/payment-gateways.test.ts tests/payment-integrity.test.ts --timeout 120000
PREFILL=1 node quota-test.mjs 2
```

build.mjs 适配原版 Bun 启动、监听和定时器，保留业务处理及动作表。disk.mjs 适配 SQLite 文件读写。定位标记发生变化会中止构建。新版本不自动执行后续业务迁移，升级前要对照原版 DDL 独立验收。

## 部署和检查

预发布使用 npx wrangler deploy --secrets-file dist/stage-secrets.json。仅首次空库执行 python3 probe.py 预发布地址 __seed。可通过 __soak 启动十分钟调度，再用 __soak_status 检查。order-test.ts 会写入虚构订单和测试人机验证配置，仅供临时测试店使用，已绑定正式组件的远端会拒绝运行。bind-widget.py 从本机受保护的 dist/widget.json 读取正式组件密钥。正式站使用 --live，测试站不加参数。

正式版在 npm run build 和 python3 live-config.py 之后执行以下命令。首次部署需要通过 probe.py 对正式 Worker 地址单独执行一次 __seed，绑定正式组件之后再验收。已有正式店只更新代码，严禁重置密钥。

```sh
npx wrangler deploy --config dist/live/wrangler.json --secrets-file dist/live/stage-secrets.json
python3 smoke.py https://qzhan-spinor.spinor-46e.workers.dev --owner
node vault-test.mjs --live
python3 smoke.py https://qzhan-spinor.pages.dev --owner
python3 public-test.py
```

gateway 是独立 Pages 项目。仅部署 gateway/site，绑定同账号的正式 Worker，Pages 密钥 GATEWAY_KEY 与正式 Worker 对应，PREVIEW_KEY 仅供预览。不要复用店主凭证。阿里云解析主机记录 ai，CNAME 值 qzhan-spinor.pages.dev。public-test.py 只在证书生效后使用。

## 运行和恢复边界

- 正式版 ALARMS=1，首次授权访问后持续运行，闹钟每次最多串行执行四项任务，积压时提前唤醒。首次建立历史 ID 队列，之后每项最近 500 条，冷启动仅检查最新记录。原 job_runs 留存为 cloud_previous_runs。风控保持检查频率，仅在日峰值上升时写入。
- 每天向单独的 Vault 对象写入包含文件的加密快照，保留最近七份。该对象仍在同一 Cloudflare 账户。私钥留在本机，备份时不需要本机在线。vault-test.mjs --live 读取最新密文，校验解密、外键、数据库完整性和收款图片。原 S3 备份路径保留，未接入真实 S3。backup-test.mjs 使用独立空库验证传统 SQLite 快照及文件归档的恢复和失败回滚。禁止直接执行不可信数据库里的 DDL。
- 单个便携 SQLite 文件和归档目前各有 16 MiB 限制，另受解码预算、内存和 CPU 限制。合并的 Vault 快照也有 16 MiB 上限。归档未保留原始修改时间。超过上限需调整备份策略，不能把旧快照当作成功的新备份。
- 真实收款使用个人二维码，先核实到账再人工确认。没有开通的邮件、供应商、Telegram、支付网关仅在隔离环境测试。无真实资金交易或外部消息。
- quota-test.mjs 使用模拟时钟，每 15 秒调用一次 alarm，统计 SQL 游标。START 可设置起始时间，PREFILL=1 为启用任务预填 500 条历史。2026-12-22 按六段各四小时模拟，空店 12,564 次任务，691,890 行读取、79,850 行写入，0 失败。未计平台内部操作、实际客流、每日归档和同账户其他项目。免费额度会随平台和业务负载变化。
