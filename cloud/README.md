# Q站单店版 Cloudflare 预发布

此目录仅用于独立的测试店。不要把正式域名、生产密钥或真实回调指向这个 Worker。访问令牌适用于整个站点，包括静态资源。测试店用 Cloudflare 官方测试 Turnstile 和虚构订单。测试商品在下单后会下架，历史订单保留。正式发布必须使用独立实例和生产验证配置。

## 运行方式

GitHub 保存源码。Worker 提供静态资源、访问检查和转发。一个 SQLite Durable Object 持有单店的业务数据和分块上传文件，alarm 负责定时任务。运行时不需要本机、隧道或 Bun 服务。默认只接受手动触发一次闹钟，未开启持续调度。仅在评估账户配额后配置 ALARMS=1，首次授权访问后开始循环。

构建时 build.mjs 替换原服务器的 Bun 启动和监听部分，保留原始 HTTP 路径和动作表。disk.mjs 适配基于文件的 SQLite 操作。入口源码中的定位标记变化会令构建失败，升级时需要审核。首次建库用原版程序在本机独立目录初始化，随后一次性导入SHA-256 摘要匹配的种子。后续部署不会自动迁移已有店铺。正式数据库升级需要单独的迁移和恢复测试。

## 复现检查

在仓库根目录以 Bun 1.4.4 安装依赖并构建 web 和 server。准备原版单店版的本机独立发行目录 dist，其中 server 指向 ../server，public 指向 ../web/dist，start.ts 来自 docker/start.ts，监听地址限定为 127.0.0.1。dist/data 是本机店铺，只读提取公开设置、微信联系方式和三张图片。运行测试还需 Node 24、npm 和 Python 3.10 以上。

以下命令在 cloud 目录执行。首次运行 seed.py，会创建独立测试密钥与临时空店。重复运行会拒绝覆盖。已有测试环境保留 dist 和 .dev.vars，跳过 seed.py。禁止提交或共享这些文件。

```sh
npm ci
python3 seed.py
python3 prepare.py
npm test
npx wrangler dev --local --port 8796
```

另开终端，在 cloud 目录验证。仅新数据库需要 __seed。

```sh
base=http://127.0.0.1:8796
python3 probe.py "$base" __seed healthz __alarm
python3 probe.py "$base" __alarm_status
python3 smoke.py "$base" --owner
bun read-test.ts
bun order-test.ts "$base"
node quota-test.mjs 2
PREFILL=1 node quota-test.mjs 2
```

预发布通过 npx wrangler deploy --secrets-file dist/stage-secrets.json 部署。脚本限定为回环地址和该测试 Worker。不要对其他环境运行 order-test.ts，它会设置测试验证密钥、创建商品并模拟店主确认收款。线上验收复用 probe.py、smoke.py 和 order-test.ts。真实密钥、访问令牌和备份文件都不进入仓库。

## 验收边界

- quota-test 使用隔离 workerd，推进模拟时钟，每 15 秒调用一次 alarm，统计 SQLite 游标计数。PREFILL 在每个启用的任务下预置 500 条记录，模拟滚动清理。真实闹钟还会在有积压时提前触发。测试不计入平台内部开销、其他项目或真实流量。
- 保留每项任务最近 500 条记录。首次启动时将原 job_runs 留存为 cloud_previous_runs，沿用已有 ID，改用整数主键并在冷启动时一次读入记录 ID。风控仍按原频率检查，日峰值仅在增长时更新。
- 自动备份与旧 SQLite 文件导入对小库验证，SQLite 文件最大 8 MiB。临时文件使用内存，备份空间检查按 16 MiB 预算执行。大额订单量、大文件、整库在线升级及生产恢复尚无等价保证。文件归档未保留原修改时间。
- staging 的 Turnstile 只验证接入流程。正式防刷、支付网关与外部回调、邮件、Telegram、上游供货、真实异地存储和长时间配额验证仍需逐项验收。禁止通过关闭安全检查来放行。
