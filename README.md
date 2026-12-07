# 巡检终端退役：双向 TLS 接收端 + 证书停用管理台 + 断线续办

巡检终端退役时，网管在网页上停用其客户端证书；终端已接单（已受理）的上传仍可收尾并取回回执，但停用后的新上传一律拒绝——**即使终端复用的是早已建立的 HTTPS 连接**。

本版在原“mTLS 停用演示”基础上，修复了题目中的断线故障：**终端收到 HTTPS 响应头后、正文收齐前连接断开时，旧终端会永久卡在 `await` 上，后续巡检报告全部发不出**。现在终端具备日志式状态机与有界续办：

- 已拿到上传号的笔：重连后**用原上传号**调 `finalize`（服务端幂等）→ `GET /receipt`，**只有从回执查询接口取到字段完整的回执才记为完成**；
- 续办有**总时限**（`RESUME_DEADLINE_MS`）和**重试上限**（`RESUME_MAX_ATTEMPTS`，指数退避）；用尽后把**原上传号记为「待核对」**（写入终端 journal），**继续上报下一笔**；
- 受理应答中断且**没拿到上传号**：记为「受理待核对」，**跳过本笔并继续上报**（不重新受理，避免产生新号/重复单）；
- 正常报送仍走 keep-alive 单连接复用；坏连接由 agent 自动重建；
- 管理页新增**按上传号查询**：接收端收尾状态、完整回执编号、SHA、时间与 HMAC 摘要，3 秒自动刷新；待核对的原号可直接在页面销账。

零第三方运行时依赖，Node.js ≥ 20 即可；交付可启动的 Docker Compose（主栈 + 专用断线演示栈），并附宿主机本地断线演示脚本。

## 组成

| 部件 | 说明 |
| --- | --- |
| `server/src/server.js` | 入口：拉起 mTLS 接收端（8443）与管理网页（8080）；装配故障注入器 |
| `server/src/mtls-api.js` | 终端侧 API：`POST /v1/uploads`（受理）、`POST /v1/uploads/:id/finalize`（幂等收尾）、`GET /v1/uploads/:id/receipt`（取完整回执）、`GET /v1/ping`；响应统一走故障感知出口 |
| `server/src/fault.js` | **新增** 断线故障注入（默认关闭，`FAULT_PROFILE`/`FAULT_RULES` 启用）：精确制造“响应头已发、正文未齐即断连”，内置 `demo` 脚本预设 |
| `server/src/admin.js` / `page.js` | 网管网页与 API：证书列表/停用/停用记录/待收尾/最近上传，**新增 `/api/uploads/lookup`、`/api/uploads/:id`、`/api/fault-inject` 与按号查询区块** |
| `server/src/store.js` | JSON 文件持久化（上传、停用记录、已知证书），重启不丢；新增上传号精确/前缀查询 |
| `terminal/terminal.js` | 样例终端 CLI（薄壳）：启动扫描 journal → 循环上报；支持 `MAX_REPORTS`（演示/自测）、SIGTERM 优雅退出 |
| `terminal/lib/runner.js` | **新增，修复核心**：健壮 HTTP 调用（截断/中断/超时必 reject，绝不挂死）、JSON journal 状态机、有界续办、完整回执校验、重启续办扫描 |
| `test/scenario.js` | 关键操作自测（**24 项断言**：原 17 项停用/复用/回执场景 + 7 项管理页按号查询） |
| `test/recovery-scenario.js` | **新增** 断线续办自测（**20 项断言**）：自起 A/B/C 三台故障接收端，驱动状态机覆盖全部续办分支 |
| `test/demo-disconnect.sh` | **新增** 宿主机本地断线演示：故障接收端 + 真实 CLI 终端 4 笔脚本化剧情 + 自动对账 |
| `test/demo-verify.js` | **新增** 演示对账器：读终端 journal，调管理 API 按上传号核对接收端状态与回执编号 |
| `test/run-local.sh` | 一键自测：证书 → 起主服务 → `scenario.js` → `recovery-scenario.js` → 清理 |
| `Dockerfile` / `docker-compose.yml` / `docker-compose.demo.yml` | 单一镜像；主栈 6 服务（certgen/server/terminal-a/b/selftest/recovery-selftest）；**独立断线演示栈** |
| `scripts/gen-certs.sh` | 生成根 CA、服务器证书（SAN 含 `server`/`localhost`/`127.0.0.1`）、terminal-a/b 客户端证书 |

## 断线问题的根因与修复

**复现（Node v22 实测事件序列）**：服务端发出 201 响应头（含 `content-length`）+ 部分正文后销毁 socket，客户端依次收到：

```
res data（正文前缀）→ res 'aborted' → req 'close' → socket 'close'
→ res 'error' (ECONNRESET, message="aborted") → res 'close' (complete=false)
```

旧 `terminal/terminal.js` 的 `call()` 只监听 `res 'end'`，且没有 `res` 的 `error/aborted/close` 处理；该故障下 `req` 并不触发 `error`，于是 Promise 既不 resolve 也不 reject。主循环是 `await cycle()` 串行的——**一笔挂死，后续报告永远不会发出**。

**修复要点（`terminal/lib/runner.js`）**：

1. `call()` 为响应流补齐 `aborted/error/close` 与单次整体超时：正文未收齐一律以 `CallError(TRUNCATED/TRANSPORT/TIMEOUT/BAD_JSON)` 拒绝，并携带已收正文前缀；Promise 有唯一结算口，绝不挂起。
2. 每笔报告落 `JOURNAL_FILE`（JSON 数组，临时文件+改名），状态机：

   ```
   accepting ──受理 201 且解析出 uploadId──▶ accepted ──▶ resuming ──GET receipt 完整一致──▶ done
        │                                          │
        └─受理应答中断、前缀中也无 UUID──▶ accept-check（受理待核对，跳过）
        （若截断前缀里已含完整 UUID，则直接取出该号进入 accepted，用原号续办）
                                                   │
                                   时限/重试上限用尽 ──▶ needs-check（原上传号待核对）
   ```

3. `resume()` 每轮先 `POST /v1/uploads/:id/finalize`（服务端幂等，重复调用返回同一回执），再 `GET /v1/uploads/:id/receipt`；校验回执 `uploadId === 原号`、`receiptId`/`signature`/`issuedAt` 齐全且 `sha256 === 本次报文体 SHA-256`，才置 `done`。
4. 预算双边界：`RESUME_MAX_ATTEMPTS`（默认 5）与 `RESUME_DEADLINE_MS`（默认 60000ms），退避 `RETRY_BASE_MS * 2^(attempt-1)`（封顶 `RETRY_MAX_MS`），等待不超过剩余时限。
5. `startupRecovery()` 在 CLI 启动时扫描 journal 中 `accepted/resuming` 记录，给每笔全新预算用原号续办——进程重启同样续得上。
6. 连接复用不变：`https.Agent({ keepAlive: true, maxSockets: 1 })`；坏 socket 销毁后 agent 自动分配新连接，日志/轨迹记录 `localPort` 与“复用/新建”。

> 服务端配合点：`finalize` 先持久化 `finalized + receipt` 再发响应，且幂等；`receipt` 只认真实收尾结果。因此“响应在传输中断、服务端其实已提交”的单子，终端重调即可取回同一回执；若终端仍耗尽预算，则管理页按原号能查到接收端的最终状态与回执编号供人工销账。

## 管理页按上传号查询

- 网页新增「按上传号查询：接收端收尾状态与回执编号」区块：输入完整 UUID 或 ≥8 位前缀，展示状态标签（已收尾/待收尾）、完整上传号、**完整回执编号**（可复制）、受理/收尾时间、字节数与 SHA-256、回执签发时间与 HMAC 摘要；查询结果随 3 秒自动刷新。
- 「尚未收尾」「最近上传」每行新增「按号查询」按钮，一键填入并查询。
- API：
  - `GET /api/uploads/lookup?q=<UUID 或前缀>` → `{ query, matches: [上传记录...] }`
  - `GET /api/uploads/<完整UUID>` → `{ upload }`（未知 404）
  - `GET /api/fault-inject` → 故障规则匹配/触发统计（仅启用注入时非 null）

## 运行（Docker Compose）

```bash
docker compose up --build                 # certgen→server→terminal-a/b（原停用演示主栈）
# 打开管理网页 http://localhost:8080/
docker compose --profile test run --rm selftest            # 24 项关键操作自测（对主 server）
docker compose --profile test run --rm recovery-selftest   # 20 项断线续办自测（容器内自起故障端）
docker compose down -v                    # 重置演示数据（含命名卷）
```

证书由 `certgen` 一次性生成到 `./certs`（已存在则跳过；`FORCE=1` 重建）。镜像基于 `node:22-bookworm-slim`，Dockerfile 已显式安装 `openssl` 供 certgen 使用；零 npm 依赖、构建无需 `npm install`。

### 断线演示栈（Compose）

```bash
docker compose -f docker-compose.demo.yml -p mtls-demo up --build
```

自动链路：`certgen → server`（`FAULT_PROFILE=demo`，发布 8443/8080）→ `demo-terminal`（真实 CLI，4 笔脚本化报告后退出）→ `demo-verify`（读共享卷 journal，调管理 API 对账，7 项断言）。随后可打开 http://localhost:8080/ 在查询框输入日志/对账输出中的上传号核对。重放先 `docker compose -f docker-compose.demo.yml -p mtls-demo down -v` 再 up。

## 运行（宿主机，便于调试）

```bash
npm run certs        # 生成证书到 ./certs（仓库已附现成证书可直接用）
npm start            # 起服务（8443 mTLS / 8080 网页）
npm run terminal:a   # 另开终端：样例终端 A 持续上报（journal=./data/terminal-a-journal.json）
npm run terminal:b   # 另开终端：样例终端 B 持续上报
npm test             # 一键自测：scenario 24 项 + recovery 20 项（自动起停服务/故障端）
npm run test:recovery   # 只跑断线续办自测（自行拉起 A/B/C 故障端，端口 8444-8446/8081-8083）
npm run demo         # 本地断线演示（见下）
```

### 本地断线演示（宿主机）

```bash
npm run demo
# 等价于 bash test/demo-disconnect.sh
# 可选：DEMO_MTLS_PORT=18443 DEMO_ADMIN_PORT=18080 npm run demo
# 可选：DEMO_NONINTERACTIVE=1 npm run demo   # 对账完成即清理退出（CI 用）
```

脚本自动起一台 `FAULT_PROFILE=demo` 的故障接收端（默认 8443/8080，端口占用会预检报错），跑真实终端 4 笔（`MAX_REPORTS=4`、`RESUME_MAX_ATTEMPTS=3`、`RESUME_DEADLINE_MS=20000`、`CALL_LOG=1`），再由 `demo-verify.js` 对账。默认演示结束后**接收端保持运行**，可开管理页按号查看，Ctrl-C 清理。产物在 `data/demo-*.{json,log}`（已被 `.gitignore` 忽略）。

演示剧情与断言一一对应：

| 报告 | 注入故障 | 终端行为 | 对账预期 |
| --- | --- | --- | --- |
| #1 | 受理响应头后只写 12 字节前缀（无完整 UUID） | 受理应答中断、拿不到号 → **受理待核对**，跳过 | journal `accept-check`、无 uploadId；接收端留有 accepted 孤儿单 |
| #2 | 受理截断但 49 字节前缀含完整 UUID；首次 finalize 头后截断；首次 receipt 响应前掐断 | 从前缀取原号；第 1 次续办 finalize 断、第 2 次 receipt 断、第 3 次取到完整回执 → **done** | 管理查询 finalized，回执编号与终端一致 |
| #3 | 该笔 3 次 finalize 全部头后截断（服务端响应前已提交收尾） | 3 次用尽 → 原号 **待核对**，继续下一笔 | 管理页按号查到接收端 `finalized` + 回执编号（人工销账依据） |
| #4 | 故障次数耗尽，全程正常 | 第 1 次续办即完成；受理/finalize/receipt 同一 localPort | done，前缀查询命中、回执一致 |

## 终端环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `TERMINAL_NAME` | `terminal-a` | 日志名 / 默认证书名 / journal key 前缀 |
| `SERVER_URL` | `https://localhost:8443` | 接收端地址（Compose 内为 `https://server:8443`） |
| `CERT_FILE` / `KEY_FILE` / `CA_FILE` | `./certs/${TERMINAL_NAME}.*` / `./certs/ca.crt` | mTLS 证书 |
| `JOURNAL_FILE` | `./data/terminal-journal.json` | 续办日志（每笔状态/事件/回执） |
| `INTERVAL_MS` | `3000` | 每笔报告间隔 |
| `CALL_TIMEOUT_MS` | `10000` | 单次请求整体超时（超时以 TIMEOUT 拒绝并计入续办尝试） |
| `RESUME_MAX_ATTEMPTS` | `5` | 单笔续办最大尝试轮数（finalize+receipt 为一轮） |
| `RESUME_DEADLINE_MS` | `60000` | 单笔续办总时限（到点即收口为待核对） |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `500` / `4000` | 指数退避基数与上限 |
| `CALL_LOG` | 关（`=1` 开） | 打印每次调用的状态、localPort、复用/新建 |
| `MAX_REPORTS` | `0`（无限） | 处理 N 笔新报告后退出（演示/自测） |

## 实测结果（本机 Node v22.23.4 / OpenSSL 3.0.22，2026-12-07 实测）

**1. 全量自测 `npm test`：退出码 0，44/44 通过**

- `test/scenario.js`：**24/24 通过**（原 17 项停用/同连接复用/停用前受理单收尾/持久化展示全部保留，新增 7 项按号查询与页面区块断言）。
- `test/recovery-scenario.js`：**20/20 通过**，关键输出：

```
PASS  R1 受理应答中断且无上传号 → accept-check（受理待核对） — outcome=accept-check
PASS  R1 接收端已在断连前落库一笔 accepted 孤儿单（管理页/列表可查）
PASS  R2 从截断受理前缀取得上传号并续办成功 → done
PASS  R2 的上传号确实来自截断响应的正文前缀（accept-partial-id 事件）
PASS  R2 所有续办调用都使用同一个原上传号 — finalize×3 receipt×2
PASS  管理 API 按上传号查到 R2 接收端已收尾且回执编号一致
PASS  A 台故障规则按脚本精确触发（4 条各 1 次）
PASS  重启后 startupRecovery 用原号把 U5 收尾并取到完整回执
PASS  R3 续办重试上限用尽 → needs-check 且保留原上传号 — attempts=3
PASS  R3 待核对号可在管理端查到接收端收尾状态与回执编号（服务端已提交）
PASS  R4 上一笔用尽后仍继续上报 → done
PASS  R4 正常报送的受理/收尾/取回执复用同一条 HTTPS 连接 — POST:201:42320 POST:200:42320 GET:200:42320
PASS  RC 续办受总时限约束收口 → needs-check — err=续办用尽（尝试 3/10 次，时限 1200ms）…TIMEOUT
断线续办自测结果: 20 通过, 0 失败
```

**2. 本地断线演示 `npm run demo`（`DEMO_NONINTERACTIVE=1`）：退出码 0，对账 7/7 通过**。终端实测剧情（节选）：

```
[demo-terminal] 上传 #1: 受理应答中断（TRUNCATED）且没拿到上传号 → 记为【受理待核对】，跳过这笔并继续上报
[demo-terminal] 上传 #2: 受理应答中断（TRUNCATED）但已从响应前缀取得上传号 c8b6a20f… → 重连后用原号续办
  ↳ …/finalize → 失败 TRUNCATED localPort=43338（第 1 次续办）
  ↳ …/receipt  → 失败 TRANSPORT ECONNRESET localPort=43348 复用连接（第 2 次续办）
  ↳ …/finalize → HTTP 200 localPort=43354 新建连接
  ↳ …/receipt  → HTTP 200 localPort=43354 复用连接
[demo-terminal] 上传 #2 完成: … 回执编号=c2007144…（续办第 3/3 次取到完整回执）
[demo-terminal] 上传 #3 … 续办第 1/3、2/3、3/3 次均 TRUNCATED
[demo-terminal] 上传 #3 原上传号 64d60b7b-… 续办时限/重试已用尽 → 记为【待核对】，继续上报下一笔
[demo-terminal] 上传 #4 完成: … 回执编号=818ce677…（续办第 1/3 次，localPort=44566 复用连接）
演示核对结果: 7 通过, 0 失败
  PASS  报告3 的待核对上传号在管理页可查：接收端状态=finalized 回执编号=83cbc7d1-…
```

故障统计与脚本完全一致：`demo-accept-no-id 触发=1/1`、`demo-accept-id-prefix 1/1`、`demo-finalize-break-once 1/1`、`demo-receipt-reset-once 1/1`、`demo-finalize-persist 3/3`。

**3. 真实 CLI 常规模式**：对无故障主服务跑 `MAX_REPORTS=3 CALL_LOG=1`，3 笔全部一次续办完成，从第 1 笔收尾起 9 次调用 `localPort` 恒为 `35774`（同一条复用连接）；SIGTERM 后优雅退出。

**4. 进程重启续办**：手工向 journal 播种一笔 `phase=accepted` 的旧单（服务端已有号、未收尾），启动真实 CLI，`startupRecovery` 用原号 `0aead612…` 收尾并取回 `sha256` 一致的完整回执，随后新报告 #100 在同一连接完成。

**5. 管理页 UI 冒烟**：用 jsdom 加载真实页面并对接本机 API（仅临时目录安装，不属于项目零依赖测试），10/10 通过：表格渲染、按完整号/前缀查询卡片显示状态与完整回执编号、未知号空态、`refresh()` 自动刷新钩子均正常；页面内嵌脚本通过 `node --check`。

**6. Compose 静态校验**：本环境无 Docker 守护进程（非特权用户，`CapEff=0`），无法实际 `compose up`；已下载官方 Compose v2.32.4 二进制对两个文件执行 `compose -f … config -q`，**均校验通过**，并交叉核对服务/依赖/卷引用一致；Compose 内各命令与上述宿主机实测命令完全相同（主机名 `server` 在服务器证书 SAN 内，demo 栈服务名也刻意取 `server`）。

**7. 原停用场景回归**：`scenario.js` 中“停用 A → 同连接 403 两次（localPort 不变）→ 停用前 U1 收尾取回执 → B 不受影响 → 拦截计数/待收尾列表”全部仍通过（见第 1 项 24/24）。

## 未完成项 / 已知限制

- **未实机 `docker compose up --build`**：当前自测环境没有 Docker 守护进程且无特权。已用 Compose v2.32.4 `config` 做完整语法/插值/引用校验，所有容器入口命令均在宿主机 Node v22 实测；Dockerfile 新增的 `apt-get install openssl` 在构建时需要访问 Debian 源（与拉取基础镜像同样需要网络）。首次在有 Docker 的机器上如遇问题请反馈。
- **终端「待核对/受理待核对」记录目前只落终端 journal 文件与日志**，尚未新增“终端→管理端”的对账回传接口；当前流程靠管理页按上传号人工核对（演示脚本 `demo-verify.js` 已把这条对账自动化）。如需管理台直接汇总各终端待核对清单，可再加一个带 mTLS 归属校验的 `POST /v1/reconciliations`。
- **管理网页无认证**：8080 假定位于受信管理网段，生产应加认证/网关。
- **停用列表为应用层实现**：未接 CRL/OCSP；吊销语义等价（按请求实时判定）。
- **容器内进程以 root 运行**（演示简化）；生产应加非 root USER 并调整卷属主。
- **存储为单文件 JSON**：演示量级够用；高并发/多实例需换数据库。
- **回执为 HMAC 签收**：非证书数字签名；如需对外可验证回执，应改用服务端私钥签名。
- **故障注入是演示/测试钩子**：`server/src/fault.js` 在未设置 `FAULT_PROFILE/FAULT_RULES` 时完全不生效，默认主栈与 `npm start` 行为与之前一致。
- 终端被停用后不会自动换证重注册（退役场景本就如此）；注意续办只针对停用前已受理的原上传号，停用后的新受理仍被 403。
- 断线演示的 `demo` 预设调用序号与 4 笔脚本严格对齐；复用 `docker-compose.demo.yml` 重放前请 `down -v` 清掉演示卷（宿主机 `npm run demo` 每次自动清理 `data/demo-*`）。
