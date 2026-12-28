# relay — WebSocket 原始 TCP 中继

在 443 上接受 WebSocket `/tunnel`，经 `X-Relay-Colams`（以及可选的 Bearer Token）鉴权、目标域名/端口校验和私网检查后，把 WebSocket 二进制帧还原成到目标服务器的原始 TCP 字节流。它不解密 TLS。

本仓库有两个实现：

- **Cloudflare Workers 版**：入口 `src/worker.ts`，实现位于 `src/worker/`，已使用统一多路复用隧道协议，见下方「Cloudflare Workers 版」。
- **NestJS / Node.js 版**：入口 `src/main.ts`，实现位于 `src/server/`，见「NestJS 版：技术栈与目录」「NestJS 版：本地运行」「NestJS 版：部署到 Koyeb」。它仍需按 [docs/Koyeb服务端统一协议改造.md](docs/Koyeb服务端统一协议改造.md) 改造后才能使用新协议。

客户端若不按 [docs/客户端统一协议改造.md](docs/客户端统一协议改造.md) 改造，将无法与统一多路复用协议的 Workers 服务端互通。

## 目录结构

~~~text
src/
  main.ts      NestJS / Node.js 入口
  worker.ts    Cloudflare Workers 入口
  server/      NestJS 版实现（模块、控制器、服务、Swagger、隧道 Hub）
  worker/      Workers 版实现（fetch 路由、多路复用状态机、帧编解码、TCP/DNS 适配）
  shared/      两套运行时共用（配置、日志、主机/端口/路径策略、公网 IP 判断）
~~~

## Cloudflare Workers 版

Worker 入口是 `src/worker.ts`：`fetch` 直接接受 WebSocket Upgrade（`WebSocketPair`），用
`cloudflare:sockets.connect()` 连接经过 DNS 校验的 IP，把 WebSocket 二进制帧还原为原始 TCP 字节。
不依赖 NestJS，也不需要 `ws` 或 `node:http` 的 `upgrade` 事件。

~~~text
src/worker.ts            Worker 入口：接上 cloudflare:sockets / node:dns 适配器
src/worker/app.ts        fetch 路由、X-Relay-Colams/Bearer 门禁、101 升级响应
src/worker/tunnel.ts     统一多路复用状态机：多 stream、DNS 校验、流式转发
src/worker/frames.ts     统一协议二进制帧编解码（4 字节大端 streamId + payload）
src/worker/tcp.ts        cloudflare:sockets.connect() + node:dns(DoH) 适配
src/worker/auth.ts       Web Crypto 的常量时间比较
src/worker/docs.ts       最小 /api-json 与 /api 页面
src/worker/logger.ts     Workers console 一行 JSON 日志
src/worker/regions.ts    ?region= 入参解析与 Service Binding 路由
scripts/worker-configs.mjs  区域清单 → wrangler 配置生成 / build / deploy
relay-regions.json       区域清单（id → placement，param）
test/worker-*.spec.ts    Worker 单测（假 WebSocket/TCP，不发外网）
wrangler.jsonc           Workers 基础配置（compatibility_date 2026-12-23）
~~~

### 本地检查与部署

~~~bash
npm ci
npm run typecheck         # Node + Workers 两套类型检查
npm test                  # 10 个文件 97 项（Node + Workers，不需要外网）
npm run build:worker      # 生成 region 配置 + 逐个 wrangler deploy --dry-run
~~~

本地开发前把 `.dev.vars.example` 复制为 `.dev.vars`，填入 `RELAY_COLAMS` 后运行 `npm run dev:worker`。
部署流程见下方「区域路由」：`npm run deploy:worker` 会先部署区域 Worker 再部署网关；每个 Worker 都必须单独设置 `RELAY_COLAMS`（按需 `RELAY_TOKEN`）。
`wrangler.jsonc` 使用 `compatibility_date = 2026-12-23`，该日期默认启用 Workers 的 Node.js 兼容层，
`node:dns`（DoH）和 `node:net`/`node:url` 可以直接用。

### 实现细节与注意事项（Workers 版）

- 协议为统一多路复用：文本控制帧 `open` → `opened`，二进制帧为 `[4 字节大端 streamId][payload]`；一条连接可并发多条流。完整定义见后文「隧道协议（统一多路复用）」。
- `RELAY_MAX_CONNS` 在 Workers 版**不强制**：多个 isolate 没有共享计数；未引入 Durable Object。需要全局硬上限时自行加 DO / Rate Limiting 绑定。
- Workers WebSocket API 不提供 `ping/pong` 与 `bufferedAmount`。因此**没有服务端 WS 心跳**；每条流用自己的写队列（`WritableStreamDefaultWriter` 串行化），整条连接的 client→target 待写字节超过 `wsHighWaterBytes`（1 MiB）时只给触发的流发 `error(id, BACKPRESSURE)` 并结束该流，连接不断。
- 平台单条入站消息上限是 32 MiB；本版在应用层检查 `LIMITS.maxPayloadBytes`（文本 32 KiB；二进制 payload 32 KiB，即整帧 32 KiB + 4 字节 id），超限以 1009 关闭且不发错误帧。出站按 32 KiB payload 切片，每片带 4 字节 streamId 头。
- 文档入口简化：只有 `/api-json` 与 `/api`（最小 HTML），不提供 Swagger UI / Knife4j / `/api-yaml`；`RELAY_DOCS_ENABLED=false` 时两者 404。
- Worker 出站 TCP 不能连 Cloudflare IP 段、私网、localhost，25 端口被封；剩下公网地址可用。运行时更新最多给旧连接约 20 分钟，之后会断开，客户端需把隧道当作可重连的短生命周期连接。
- 免费计划是 10 ms CPU/invocation、128 MB 内存；生产应评估 Workers Paid。

### 区域路由（Placement Hints，Workers 版）

> 接入方（客户端 / 桌面端）要改的部分见 [docs/接入方修改文档.md](docs/接入方修改文档.md)。

Cloudflare 的 `placement` 是**按 Worker、部署级别**配置的，无法在一个 Worker 的 fetch 里按请求切换。
这里采用「网关 Worker → Service Binding → 区域 Worker」的布局：网关不配 placement；区域 Worker 才各自配置 `placement`。
`?region=` 必须放在 **WebSocket 升级请求的 URL** 上（建连后的 `open` 帧里再带 region 已经晚于 placement 决策）。

~~~text
wss://<网关>/tunnel?region=us
        → 网关 Worker（无 placement，入口就近执行）读 region
        → env.RELAY_REGION_US.fetch(原 Request)          // Service Binding
        → colams-us（placement.region = aws:us-east-1）
        → cloudflare:sockets.connect()                     // 从该区域 Worker 出网
~~~

- 不带 `region` / 空值：在当前（网关）Worker **本地执行**，行为与之前完全一样。
- `region` 命中：原样转发给对应区域 Worker（保留 Upgrade 与鉴权头，不消费请求体）。
- 未知 region：先过 colams 门禁，然后返回 400 `{"error":"unknown_region","region":"...","available":["sg","us"]}`。
- `routes` 指向的 binding 不存在 → 500 `region_binding_missing`；不静默回退本地。配置非法 → 500 `config_error`。
- 区域 Worker 的 `workers_dev` 与 `preview_urls` 由脚本关闭，不暴露公网入口，只通过网关的 Service Binding 访问。

区域配置在 `relay-regions.json`（改完重新部署即可，不需要改代码）：

~~~json
{
  "param": "region",
  "regions": {
    "us": { "placement": { "region": "aws:us-east-1" } },
    "sg": { "placement": { "region": "aws:ap-southeast-1" } }
  }
}
~~~

- `regions.<id>.placement` 用 Wrangler 的 placement 对象；也接受字符串简写，如 `"aws:us-east-1"`。
- `workerName` 可选，默认 `<wrangler.jsonc 的 name>-<id>`（当前为 `colams-us` / `colams-sg`）。`wrangler.jsonc` 的 `name` 必须与 Cloudflare Dashboard 里的 Worker 名称一致（当前为 `colams`），否则 Workers Builds 会报 name conflict。
- Service Binding 名由区域 id 自动生成：`RELAY_REGION_<ID大写>`（例如 `RELAY_REGION_US`）。
- `param` 可改查询参数名（默认 `region`）。不要手动设置 `RELAY_REGION_PARAM` / `RELAY_REGION_ROUTES`，它们由生成脚本写入网关。
- 脚本生成 `.wrangler/worker-configs/{gateway,region-<id>}.json`；`wrangler.jsonc` 仍是所有 Worker 的基础配置。

~~~bash
npm run worker:config   # 只生成 .wrangler/worker-configs/*.json
npm run build:worker    # 生成配置，并对每个 Worker 执行 wrangler deploy --dry-run
npm run deploy:worker   # 先生成配置，先部署全部区域 Worker，再部署网关 Worker
~~~

> 部署时记得：**Wrangler secret 不会从一个 Worker 继承到另一个 Worker**。区域 Worker 也走同一套门禁，
> 所以每个 Worker 都要设置同样的 `RELAY_COLAMS`、按需 `RELAY_TOKEN`。非 secret 的 `vars` 会由脚本从 `wrangler.jsonc` 复制。

~~~bash
# 每个 Worker（gateway、region-us、region-sg）各执行一次；$KEY 例如 RELAY_COLAMS
npx wrangler secret put RELAY_COLAMS --config .wrangler/worker-configs/gateway.json
npx wrangler secret put RELAY_COLAMS --config .wrangler/worker-configs/region-us.json
# 也可以批量：npx wrangler secret bulk <json-or-.env 文件> --config <上述配置路径>
~~~

#### 验收 placement

1. 用 `/healthz?region=us` 验证请求确实到了区域 Worker——响应头的 `cf-placement` 应为 `remote-<机房>`（`local-<机房>` 表示没有走远）：

~~~bash
curl -sS -D - -o /dev/null -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<网关>/healthz?region=us" | grep -i '^cf-placement:'
~~~

2. 打开调试路由（默认关闭）：在 `wrangler.jsonc` 的 `vars` 里临时加 `"RELAY_DEBUG_ENABLED": "true"` 后重新 `npm run deploy:worker`（vars 会复制到每个 Worker）。
   调试路由仍需 `X-Relay-Colams`（不在豁免路径内）：

~~~bash
curl -sS -X POST -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<网关>/debug/egress/migoo?region=us"
# -> 原样返回 https://us.migoo.ai/beeai/api/v1/auth/ip-region 的 JSON，看 results.region
~~~

3. 最终用 `wss://<网关>/tunnel?region=us` 真建隧道到 `us.migoo.ai:443`，并确认 `https://migoo.ai/` 不再跳 `/region-blocked`。
   `placement` 只是 hint，不是出口国家保证；`cf-placement` 和 `ip-region.results.region` 都要看，并跨几分钟重复验证。
4. 如果启用了 `RELAY_ALLOWED_HOSTS` 白名单，记得把 `migoo.ai` 加进去（后缀匹配覆盖 `us.migoo.ai` 等子域）。



## NestJS 版：技术栈与目录

- Node.js >= 22，NestJS 12（`@nestjs/common` / `@nestjs/core` / `@nestjs/platform-express`），TypeScript
- `ws`：在 Nest 的 HTTP server 的 `upgrade` 事件上处理 WebSocket 隧道
- `@nestjs/swagger` 生成 OpenAPI 3.0 与 Swagger UI；`nestjs-knife4j-plus` 提供 Knife4j UI
- Vitest；`npm run build` 通过 Nest CLI 输出 `dist/main.js`

~~~text
./
  src/main.ts                       读配置 → 创建 Nest → colams 门禁 → 文档 → 监听 0.0.0.0:$PORT
  src/server/app.module.ts          DynamicModule：controllers + RELAY_CONFIG + RelayService
  src/server/relay.service.ts       启动时把 TunnelHub.handleUpgrade 挂到 http.Server 的 'upgrade'
  src/server/tunnel-hub.ts          升级鉴权、域名/端口校验、SSRF、隧道状态机
  src/server/colams-gate.ts         X-Relay-Colams 全局门禁（HTTP middleware 与最前面的升级检查）
  src/server/health.controller.ts   GET /healthz
  src/server/tunnel.controller.ts   /tunnel 普通 HTTP → 426，并在 OpenAPI 中文档化
  src/server/docs.ts                DocumentBuilder + SwaggerModule + knife4jSetup
  src/shared/config.ts              环境变量解析、LIMITS 与参考域名清单
  src/shared/host-policy.ts         主机名规范化与后缀白名单
  src/shared/ip.ts                  公网 IP 判断（IPv4 + IPv6 + IPv4-mapped）
  src/shared/logger.ts              一行一条 JSON 日志
  src/shared/path-policy.ts         colams 豁免路径（Node 与 Worker 共用）
  src/worker.ts, src/worker/        Cloudflare Workers 版（见上方「Cloudflare Workers 版」）
  test/*.spec.ts                    Vitest：Node + Workers 单测
  Dockerfile                        多阶段构建
~~~

## NestJS 版：本地运行

~~~bash
npm ci
npm run build
RELAY_COLAMS='local-colams' PORT=8000 npm run start:prod

# 另开终端
curl -sS http://127.0.0.1:8000/healthz                         # {"ok":true}
curl -sS http://127.0.0.1:8000/api-json | jq '.info.title'
# 本地文档：http://127.0.0.1:8000/api、/doc.html、/api-json、/api-yaml
~~~

开发时可用 `npm run start:dev`。只有 `RELAY_COLAMS` 是建议设置的；不设 `RELAY_TOKEN` 时只靠 `X-Relay-Colams` 门禁。

~~~bash
npm test               # 97 项，10 个文件，不需要外网（Node + Workers）
npm run typecheck      # tsconfig.server.json + tsconfig.worker.json（根 tsconfig.json 用 project references 路由）
~~~

测试注入假 DNS、本地 echo TCP server 和本地 WebSocket，不发出外网连接。覆盖：token/401、域名白名单与默认全放行、端口白名单、全部 DNS 结果的私网检查、带 URL 分隔符的 host、协议误用错误码、`X-Relay-Colams` 门禁与文档豁免、超时、最大并发、32 KiB 分帧、心跳，以及 Nest HTTP、Swagger UI、`/api-json`、Knife4j 的 e2e。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `8000` | 仅 NestJS 版使用；Koyeb 注入的端口。进程固定监听 `0.0.0.0:$PORT`。 |
| `RELAY_COLAMS` | 否 | `colams` | **唯一建议设置的变量**。除豁免路径外的所有 HTTP 请求与 WebSocket Upgrade 必须带 `X-Relay-Colams: <值>`，否则 403。空白值启动失败；建议用 Koyeb Secret 设成随机值。 |
| `RELAY_TOKEN` | 否 | 未设置 | 可选。非空且不含空白即可（没有最小长度）。设置后 `/tunnel` 升级还必须带 `Authorization: Bearer <RELAY_TOKEN>`；不设置则跳过 Bearer 校验，只有 colams 门禁。 |
| `RELAY_ALLOWED_HOSTS` | 否 | 允许所有合法域名 | 逗号分隔的域名**后缀**；`qq.com` 同时匹配 `qq.com` 与 `*.qq.com`；也接受 `.qq.com` / `*.qq.com`。不接受 IP 字面量。**不设置（或设为 `*` / 空值）时允许所有合法域名**；设置具体清单时只允许清单内的域名及其子域。 |
| `RELAY_ALLOWED_PORTS` | 否 | `443,80` | 逗号分隔的目标端口（1–65535 的整数）。 |
| `RELAY_MAX_CONNS` | 否 | `256` | 仅 NestJS 版强制：同时活动的 WebSocket 隧道上限；超限的新升级返回 HTTP 503（带 `Retry-After: 5`）。 |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error` / `silent`。 |
| `RELAY_DOCS_ENABLED` | 否 | `true` | NestJS 版挂载 Swagger UI、`/api-json` 与 Knife4j；Workers 版只保留 `/api-json` 与 `/api`；`false` 时这些路径 404。 |
| `RELAY_DEBUG_ENABLED` | 否 | `false` | **仅 Workers 版**：开启 `/debug/egress/migoo` 诊断路由（仍需 `X-Relay-Colams`），用于验收 placement 出网地区；生产建议关闭。 |
| `RELAY_REGION_PARAM` | 否 | `region` | **仅 Workers 版**：选择区域的查询参数名；由 `worker-configs.mjs` 写入网关 vars。 |
| `RELAY_REGION_ROUTES` | 否 | 未设置 | **仅 Workers 版**：JSON 对象（区域 id → Service Binding 名）；未设置 / `{}` 表示没有区域可路由，全部本地执行。由生成脚本写入网关 vars。 |

**最小配置**：只设 `RELAY_COLAMS=<随机值>` 即可启动；请求带 `X-Relay-Colams: <同样的值>`。默认 `colams` 很弱，只适合当过滤误扫的门槛。

> 桌面端注意：`desktop/src/main.ts` 只要 wsUrl 非空就认为 relay 已配置（是否走 Koyeb 由客户端自己决定）。`RELAY_TOKEN` 只有 relay 侧设置时才需要同步填到桌面界面；留空时请求不带 `Authorization`。桌面端只从环境变量读 `RELAY_COLAMS`（无界面字段），必须与 relay 一致。

内置参考清单（`src/shared/config.ts` 的 `DEFAULT_ALLOWED_HOSTS`，需要收紧时复制到 `RELAY_ALLOWED_HOSTS` 使用；**不设置该变量时默认允许所有合法域名，本清单不自动生效**）：

~~~text
qq.com,gtimg.com,gtimg.cn,qlogo.cn,weixin.qq.com,weixin.com,wechat.com,qpic.cn,tencent.com,tencent-cloud.net,tencent-cloud.com,tencentcs.com,tencentcloudapi.com,myqcloud.com,qcloud.com,tencentmusic.com,tencentvideo.com,workbuddy.cn,workbuddy.ai,codebuddy.cn,codebuddy.ai
~~~

启动时任何非法配置会打印具体错误并退出（错误信息不打印环境变量的值）。日志里出现 `HOST_NOT_ALLOWED` 时，日志中的 `host` 可以用来按实际流量补 `RELAY_ALLOWED_HOSTS` 清单。

## HTTP 路由与文档入口

| 请求 | 行为 |
| --- | --- |
| `GET /healthz` | `200 {"ok":true}`；无需 `X-Relay-Colams`。 |
| 除 `/healthz` 与文档入口外的 HTTP（含未知路径和 Upgrade） | 先过 `X-Relay-Colams`；缺失/错误 → `403 {"error":"colams_required"}`。 |
| `GET /tunnel` 且带 WebSocket Upgrade | 先过 colams；设置了 `RELAY_TOKEN` 时再校验 `Authorization: Bearer <token>`（失败 401，带 `WWW-Authenticate: Bearer`）；超过 `RELAY_MAX_CONNS` 返回 503。通过后由 TunnelHub 接管。 |
| `/tunnel` 的普通 HTTP 请求 | `426 {"error":"upgrade_required"}`，响应带 `Upgrade: websocket`。 |
| `GET /api` | Swagger UI（文档开启时，`@nestjs/swagger`）。 |
| `GET /api-json`、`GET /api-yaml` | OpenAPI 3.0 JSON / YAML（文档开启时）。 |
| `GET /doc.html` | Knife4j UI（文档开启时）。 |
| `GET /services.json` | Knife4j 的服务配置（文档开启时）。 |

`X-Relay-Colams` **豁免**的路径：`/healthz`、`/api`、`/api/*`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json`、`/favicon.ico`、`/robots.txt`、`/assets/*`。文档入口及静态资源不需要 `X-Relay-Colams`。

- 只有一份由 controller/DTO 装饰器生成的 OpenAPI 文档；Knife4j 读取同一份 `/api-json`。`RELAY_DOCS_ENABLED=false` 时这些路径不再挂载（404）。
- OpenAPI 里声明了 `relay-token` HTTP Bearer securityScheme；`X-Relay-Colams` 没有作为 securityScheme 建模。Swagger UI 的 **Authorize** 只能设 Bearer，不会自动带 `X-Relay-Colams`。
- **Swagger / Knife4j 的 Try it out 不能做 WebSocket Upgrade**：普通 HTTP 打到 `/tunnel` 时，带对 colams 才会得到 426。不带 colams 的 Try it out 会先被门禁拦成 403。真正调用请使用后文「隧道协议（统一多路复用）」的握手流程。
- 因 `@All()` 会把 `/tunnel` 展开成 7 个 HTTP method；它们都只是 426 的文档化视图，不影响 WebSocket 入口。

## 隧道协议（统一多路复用）

完整定义与错误语义见 [docs/统一多路复用隧道协议.md](docs/统一多路复用隧道协议.md)。当前只有这一套协议，不再区分 v1 / v2。

一条 WebSocket 可以同时承载多条目标 TCP 流。升级与鉴权不变：

~~~text
1. 带 X-Relay-Colams: <值>（设置了 RELAY_TOKEN 时再带 Authorization: Bearer <值>）完成 WebSocket Upgrade；可带 ?region=us
2. client 发文本帧：{"type":"open","id":1,"host":"www.qq.com","port":443}
3. relay 校验 host/port → DNS → 私网检查 → 直连已校验 IP；成功后发文本帧：{"type":"opened","id":1}
4. 双向二进制帧：[4 字节大端 streamId][payload...]（payload ≤ 32 KiB）
5. target EOF 时 relay 发 {"type":"fin","id":1}；客户端也可以发 {"type":"fin","id":1} 结束该流
~~~

- 一条连接上可用不同 `id` 同时开多条流（`opening` + `open` 最多 64 条）。一条流的 `error` / `fin` 只结束该流；只有 WebSocket 关闭才终止全部流。
- `id` 是 1..4294967295 的整数，同一连接活跃期间不能重复；流结束后可以复用。重复 `open` → `STREAM_EXISTS`；超限 → `STREAM_LIMIT`。
- 升级后 10s 内没有收到第一条通过校验（host/port 合法并开始建连）的 `open` → 连接级 `HANDSHAKE_TIMEOUT`（1008）。之后连接可空闲等待新的 `open`。
- 在 `opened` 之前给该流发二进制数据 → 该流 `NOT_CONNECTED`；对未知或已结束 `id` 的二进制 / `fin` 帧直接忽略。
- 文本控制帧随时可发（不再有 `UNEXPECTED_TEXT`）。旧 `connect` / `connected` 格式已废除：旧 `{"type":"connect"}` 会得到连接级 `INVALID_MESSAGE`（1002）并被关闭。

### 错误码

**流级**：`{"type":"error","id":N,"code":"...","message":"..."}`，只结束该流，**不关闭 WebSocket**。

| `code` | 含义 |
| --- | --- |
| `HOST_NOT_ALLOWED` | host 非法，或不在 `RELAY_ALLOWED_HOSTS` 内 |
| `PORT_NOT_ALLOWED` | 端口不在 `RELAY_ALLOWED_PORTS` 内 |
| `DNS_FAILED` | DNS 失败、超时、空结果或结果过多（>16 条） |
| `PRIVATE_ADDRESS` | 任一 DNS 结果为非公网地址，整条流拒绝 |
| `CONNECT_TIMEOUT` | 该流的目标 TCP 连接超出 15s 预算 |
| `CONNECT_FAILED` | 该流的目标 TCP 连接失败（非超时） |
| `NOT_CONNECTED` | 该流收到 `opened` 之前就发了数据 |
| `TARGET_ERROR` | 建连后该流的目标 socket 读写错误 |
| `BACKPRESSURE` | client→target 待写队列超过 `wsHighWaterBytes`；只结束该流 |
| `STREAM_EXISTS` | 该 `id` 在这条连接上仍在使用（重复 `open`） |
| `STREAM_LIMIT` | 活动流数达到 64 条上限 |
| `INTERNAL_ERROR` | 该流的未预期服务端错误 |

**连接级**（没有 `id`；随后关闭 WebSocket）：

| `code` | 含义 | WS close code |
| --- | --- | --- |
| `INVALID_JSON` | 文本控制帧不是合法 JSON | 1002 |
| `INVALID_MESSAGE` | 未知 `type`、非对象控制帧、非法 `id`、二进制帧不足 4 字节等 | 1002 |
| `HANDSHAKE_TIMEOUT` | 升级后 10s 内没有收到第一条通过校验的 `open` | 1008 |
| `INTERNAL_ERROR` | 连接级未预期错误 | 1011 |

> 超过 `maxPayloadBytes` 的文本（32 KiB UTF-8）或二进制帧（payload > 32 KiB）由本版以 close code 1009 关闭，不发 JSON error 帧。

### 诊断日志（DNS / 连接）

日志是一行一条 JSON。`LOG_LEVEL=debug` 时还会输出每次解析与连接尝试；连接级事件带 `conn`，流级事件还带 `stream` / `host` / `port`，不会输出 token、`X-Relay-Colams` 或代理凭据。

| event | level | 字段 | 说明 |
| --- | --- | --- | --- |
| `dns_lookup_ok` | debug | `addresses:[{address,family}]`, `addressCount`, `durationMs` | DNS 解析成功，记录完整结果 |
| `dns_lookup_failed` | warn | `code`, `message`, `durationMs` | DNS 抛错 / 超时（如 `ENOTFOUND`、`ETIMEDOUT`） |
| `dns_lookup_empty` | warn | `durationMs` | 解析结果为空 |
| `dns_too_many_addresses` | warn | `addresses`, `addressCount`, `maxAddressesPerHost` | 结果超过上限 |
| `private_address_rejected` | warn | `addresses`（完整解析结果）, `blocked`，`addressCount`, `durationMs` | 触发 `PRIVATE_ADDRESS`；`addresses` 里就是 relay 实际拿到的 IP |
| `connect_attempt_failed` | debug | `address`, `attempt`, `attemptCount`, `timeoutMs`, `durationMs`, `code`, `message` | 单个地址连接失败 |
| `connect_attempts_exhausted` | warn | `attemptCount`, `addressCount`, `lastCode`, `lastMessage`, `durationMs` | 所有地址都试完，随后发 `CONNECT_TIMEOUT` / `CONNECT_FAILED` |
| `connect_ok` | info | `address`, `attempt`, `attemptCount`, `durationMs` | 连上目标，带实际选中的地址 |
| `stream_error` / `connection_error` | warn | `code`, `message` | 流级错误（带 `stream`）/ 连接级错误 |

> 排查 `PRIVATE_ADDRESS`：看 `private_address_rejected.addresses` 与 `blocked`，那是 relay 侧 DNS 实际返回的全部结果（含 family）。

### 资源限制与行为（Workers 当前值，`src/shared/config.ts` 的 `LIMITS`）

| 项目 | 值 |
| --- | --- |
| Upgrade → 第一条通过校验的 `open` 超时 | 10s |
| 每条流 `open` → TCP 连接成功的预算 | 15s（多 IP 共享；优先 IPv4） |
| 最大单个 payload / 文本控制帧 | 32 KiB；target→client 的 payload 也按 32 KiB 切片 |
| 每条连接活动流上限 | 64（`opening` + `open`） |
| client → 目标待写队列（整条连接共享） | 1 MiB（`wsHighWaterBytes`）；超出只对触发的流发 `BACKPRESSURE` 并结束该流 |
| DNS 结果数上限 | 16 |
| 心跳 | Workers 版无 `ws.ping/pong`，不定义应用层心跳；断线后重连并重新 `open` |

SSRF 关键点：先对**所有** DNS 结果做 `isPublicAddress`；任一不通过就整条流拒绝；随后用已校验的 **IP**（不再 hostname）调用连接，避免二次解析。host 规范化用 `domainToASCII`，并先拒绝 `/ : ? @` 等 URL 分隔字符与 IP 字面量。

#### 待同步改造的实现

- NestJS / Koyeb 版（`src/server/tunnel-hub.ts`）：见 [docs/Koyeb服务端统一协议改造.md](docs/Koyeb服务端统一协议改造.md)。改造前它仍是旧单流格式，不能与新协议互通。
- 客户端 / local-proxy：见 [docs/客户端统一协议改造.md](docs/客户端统一协议改造.md)。

## NestJS 版：部署到 Koyeb

Koyeb 会注入 `$PORT`；`src/main.ts` 监听 `0.0.0.0:$PORT`。`Dockerfile` 是多阶段构建：build 阶段 `npm ci && npm run build`，runtime 阶段仅生产依赖并以非 root 的 `node` 用户运行 `node dist/main.js`。

### GitHub 集成

| Koyeb 配置项 | 值 |
| --- | --- |
| Builder | **Dockerfile** |
| Work directory | **`/`（仓库根）**——本独立仓库的根目录就是应用根，不能再填 `relay` |
| Dockerfile path | `Dockerfile`（相对 Work directory） |
| Port / protocol | `8000` / HTTP |
| Route | `/` → 8000 |
| Health check | HTTP GET `/healthz` |
| Environment | `RELAY_COLAMS=<随机值>`（另可设 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 供桌面端/收紧域名） |

**注意**：本仓库的根目录就是应用根（Dockerfile 与 package.json 均在根目录）。用 GitHub 集成时选 Dockerfile builder，Work directory 留在 `/`。

环境变量的 **Name** 必须是 `RELAY_COLAMS`，不是 `x-relay-colams`。`x-relay-colams` 是 HTTP Header 名；Koyeb 会以 `must be a valid environment variable name` 拒绝含连字符的变量名。

### 用 Koyeb CLI 直接上传仓库根目录

~~~bash
brew install koyeb/tap/koyeb
koyeb login

# 建议随机：只生成一个 colams 门禁 secret
mkdir -p ~/.config/colams-relay
umask 077
openssl rand -hex 24 > ~/.config/colams-relay/relay-colams
koyeb secrets create relaycolams --value-from-stdin < ~/.config/colams-relay/relay-colams

# 当前服务为 colams/relay；region 例如 was / fra
koyeb deploy . colams/relay \\
  --type web \\
  --archive-builder docker \\
  --regions was \\
  --ports 8000:http \\
  --routes /:8000 \\
  --checks 8000:http:/healthz \\
  --env 'RELAY_COLAMS={{secret.relaycolams}}' \\
  --wait
~~~

- CLI 上传的目录就是构建上下文，所以在仓库根目录用 `.`，不需要 Work directory 覆盖。
- 如要用桌面端：另建一个 `RELAY_TOKEN` secret（例如 `koyeb secrets create relaytoken ...`），并在 deploy 时加 `--env 'RELAY_TOKEN={{secret.relaytoken}}'`；桌面界面填同一个 token（relay 不设 `RELAY_TOKEN` 时桌面端可留空）。
- 免费/旧 Starter 只能选 FRA / WAS；付费区域先测延迟。
- 文档默认开启；不需要在线文档时设 `RELAY_DOCS_ENABLED=false`。
- 不要把 token 直接塞命令行或 URL；用 Secret 引用；也不要在日志/回复里打印。

### 部署后验证

控制台 **Service → Overview / Domains** 显示的 **Service URL** 是 **https://colams.koyeb.app**。设 `BASE=https://colams.koyeb.app` 后：

~~~bash
curl -sS "$BASE/healthz"                                  # {"ok":true}
curl -sS "$BASE/api-json" | jq '.info, (.paths | keys)'   # 含 /healthz 与 /tunnel
# 本机若只有上游代理能出网：curl -x "$https_proxy" ...
~~~

- `/api`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json` 不带 Header 应可访问（文档开启时）。
- 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 → 403；带对是 426（普通 HTTP）或进入 Upgrade。
- 遇到 `{"code":10,"message":"invalid request",...}` 不是 relay 的响应（它以 `{"error":"..."}` / `{"ok":true}` 为主）；核对是否用对了当前 Service URL/route，别用旧服务域名。`502 Service unavailable` 则说明实例未就绪/Health Check 未过，先看 Deployments 日志。

### 上线检查清单

- [ ] `GET /healthz` 返回 200 `{"ok":true}`。
- [ ] `/api`、`/api-json`、`/doc.html` 可达；或已设 `RELAY_DOCS_ENABLED=false` 确认 404。
- [ ] 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 403；`/healthz` 与文档入口不带 Header 仍 200。
- [ ] 设了 `RELAY_TOKEN` 时，无/错 Bearer 的升级 401；URL 查询串里的 token 不通过。
- [ ] 设置 `RELAY_ALLOWED_HOSTS` 清单时，清单外域名返回 `HOST_NOT_ALLOWED`；不设时任意合法域名（如 `www.qq.com:443`）都能连，IP 字面量仍返回 `HOST_NOT_ALLOWED`；`169.254.169.254`、`127.0.0.1` 等解析结果返回 `PRIVATE_ADDRESS`。
- [ ] （Koyeb 版按改造文档完成后）正确的 WS 客户端发 `{"type":"open","id":1,"host":"www.qq.com","port":443}` 收到 `{"type":"opened","id":1}`，双向二进制数据帧带 `streamId`；随后由 local-proxy 做完整 TLS 验收。
- [ ] Koyeb 日志是 JSON 行，只有 host/port/result/code 等，不含 token、URL 路径、查询串、Cookie、请求体。
- [ ] 实例数 1；免费实例 1 小时 scale-to-zero、30 分钟 keepalive 的效果未验证（keepalive 未实现）。

## 已知问题（审计）

审计发现两个 relay 运行时缺陷，当前代码尚未修复：

- **F1（高）**：有活动 WebSocket 时，`SIGTERM` / `app.close()` 会挂在 HTTP server close，必须等连接超时，不能按预期发 1001 并优雅退出。
- **F2（中）**：持续 client→target 背压时，`ws.pause()` 连 pong 也读不进来，25–50s 后心跳会误杀本来健康的连接。
