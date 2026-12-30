# relay — Cloudflare Workers WebSocket 原始 TCP 中继

在 443 上接受 WebSocket `/tunnel`，经 `X-Relay-Colams`（以及可选的 Bearer Token）鉴权、目标域名/端口校验和私网检查后，把 WebSocket 二进制帧还原成到目标服务器的原始 TCP 字节流。它不解密 TLS。

本仓库仅包含 **Cloudflare Workers 版** 实现，入口是 `src/worker.ts`，部署配置是 `wrangler.jsonc`。

客户端（`relay-desktop`）已完成 [docs/客户端统一协议改造.md](docs/客户端统一协议改造.md) 的统一多路复用改造；仍使用旧 `connect` / `connected` 单流协议的客户端无法与本 Workers 服务端互通。接入方变更见 [docs/接入方修改文档.md](docs/接入方修改文档.md)。

## 目录结构

~~~text
src/
  worker.ts    Worker 入口
  worker/      Worker 实现（fetch 路由、多路复用状态机、帧编解码、TCP/DNS 适配、区域路由）
  shared/      Worker 内部共用（配置、日志类型、主机/端口/路径策略、公网 IP 判断）
scripts/worker-configs.mjs  区域清单 → wrangler 配置生成 / build / deploy
relay-regions.json          区域清单（id → placement，param）
wrangler.jsonc              Workers 基础配置（compatibility_date 2026-12-23）
test/                        Worker 单测（vitest；npm test）
protocol.json                三仓库共用协议契约（与 koyeb-relay、relay-desktop 逐字节一致）
security-vectors.json        三仓库共用安全测试向量
docs/                       协议、接入、客户端改造与 Placement 说明
~~~

## 本地检查与部署

~~~bash
npm ci
npm test                  # Worker 单测（协议 / 应用 / 区域 / 配置 / 契约）
npm run typecheck         # Workers 类型检查
npm run build             # 类型检查 + 生成 region 配置 + 逐个 wrangler deploy --dry-run（Cloudflare 构建命令）
npm run build:worker      # 仅生成 region 配置 + 逐个 wrangler deploy --dry-run
~~~

本地开发前把 `.dev.vars.example` 复制为 `.dev.vars`，填入 `RELAY_COLAMS` 后运行 `npm run dev:worker`。
本地工具链（npm / wrangler / tsc）需要 Node.js >= 22；Worker 运行时由 Cloudflare 提供。
部署流程见下方「区域路由」：`npm run deploy:worker` 会先部署区域 Worker 再部署网关；每个 Worker 都必须单独设置 `RELAY_COLAMS`（按需 `RELAY_TOKEN`）。
`wrangler.jsonc` 使用 `compatibility_date = 2026-12-23`，使 Worker 代码里的 `node:dns`（DoH）、`node:net`/`node:url` 兼容导入可直接使用。

### 实现细节与注意事项

- 协议为统一多路复用：文本控制帧 `open` → `opened`，二进制帧为 `[4 字节大端 streamId][payload]`；一条连接可并发多条流。完整定义见后文「隧道协议（统一多路复用）」。
- 没有全局连接数上限变量：多个 isolate 没有共享计数，未引入 Durable Object。需要全局硬上限时自行加 DO / Rate Limiting 绑定。
- Workers WebSocket API 不提供 `ping/pong` 与 `bufferedAmount`。因此**没有服务端 WS 心跳**；每条流用自己的写队列（`WritableStreamDefaultWriter` 串行化），整条连接的 client→target 待写字节超过 `wsHighWaterBytes`（1 MiB）时只给触发的流发 `error(id, BACKPRESSURE)` 并结束该流，连接不断。
- 平台单条入站消息上限是 32 MiB；本版在应用层检查 `LIMITS.maxPayloadBytes`（文本 32 KiB；二进制 payload 32 KiB，即整帧 32 KiB + 4 字节 id），超限以 1009 关闭且不发错误帧。出站按 32 KiB payload 切片，每片带 4 字节 streamId 头。
- 文档入口简化：只有 `/api-json` 与 `/api`、`/doc.html`（最小 HTML）；`RELAY_DOCS_ENABLED=false` 时这些路径返回 404。
- Worker 出站 TCP 不能连 Cloudflare IP 段、私网、localhost，25 端口被封；剩下公网地址可用。运行时更新最多给旧连接约 20 分钟，之后会断开，客户端需把隧道当作可重连的短生命周期连接。
- 免费计划是 10 ms CPU/invocation、128 MB 内存；生产应评估 Workers Paid。

## 区域路由（Placement Hints）

> 接入方（客户端 / 代理接入方）要改的部分见 [docs/接入方修改文档.md](docs/接入方修改文档.md)。

更完整的通用 Placement 说明与诊断步骤见 [docs/egress-region-placement.md](docs/egress-region-placement.md)。

Cloudflare 的 `placement` 是**按 Worker、部署级别**配置的，无法在一个 Worker 的 fetch 里按请求切换。
这里采用「网关 Worker → Service Binding → 区域 Worker」的布局：网关不配 placement；区域 Worker 才各自配置 `placement`。
`?region=` 必须放在 **WebSocket 升级请求的 URL** 上（建连后的 `open` 帧里再带 region 已经晚于 placement 决策）。

~~~text
wss://<网关>/tunnel?region=us
        → 网关 Worker（无 placement，入口就近执行）读 region
        → env.RELAY_REGION_US.fetch(原 Request)          // Service Binding
        → <name>-us（placement.region = aws:us-east-1）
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
- `workerName` 可选，默认 `<wrangler.jsonc 的 name>-<id>`。`wrangler.jsonc` 的 `name` 必须与 Cloudflare Dashboard 里的 Worker 名称一致，否则 Workers Builds 会报 name conflict。
- Service Binding 名由区域 id 自动生成：`RELAY_REGION_<ID大写>`（例如 `RELAY_REGION_US`）。
- `param` 可改查询参数名（默认 `region`）。不要手动设置 `RELAY_REGION_PARAM` / `RELAY_REGION_ROUTES`，它们由生成脚本写入网关。
- 脚本生成 `.wrangler/worker-configs/{gateway,region-<id>}.json`；`wrangler.jsonc` 仍是所有 Worker 的基础配置。

~~~bash
npm run worker:config   # 只生成 .wrangler/worker-configs/*.json
npm run build:worker    # 生成配置，并对每个 Worker 执行 wrangler deploy --dry-run
npm run deploy:worker   # 本地：先部署全部区域 Worker，再部署网关 Worker（Workers Builds 中只部署网关）
npm run deploy:regions  # 只部署区域 Worker（colams-us / colams-sg），用于首次创建或区域代码更新
~~~

> Cloudflare Workers Builds 的 Git 集成：Build command 用 `npm run build`，Deploy command 用 `npm run deploy:worker`。
> 默认的 `wrangler deploy` 只会按根 `wrangler.jsonc` 部署网关 `colams`，不会部署 `colams-us` / `colams-sg`，也不带 Service Binding 与 `RELAY_REGION_ROUTES`，`?region=` 会失效。
> Workers Builds 一个 Git 项目只能部署它绑定的那个 Worker：构建环境会注入 `WRANGLER_CI_MATCH_TAG`，Wrangler 部署前校验目标 Worker 必须存在且就是这个 Worker，所以脚本在检测到该变量时只部署网关（使用带 Service Binding 与路由变量的 `gateway.json`）。**首次部署**或区域 Worker 有更新时，需在已登录 wrangler 的本机执行 `npm run deploy:regions`（或 `npm run deploy:worker` 全量一次）创建/更新 `colams-us`、`colams-sg`；否则网关部署会报 `10143`。也可为每个区域 Worker 各建一个独立的 Workers Builds 项目。
> 另外，Workers Builds 会注入 `WRANGLER_CI_OVERRIDE_NAME=<CI 项目名>` 让 Wrangler 强制改名；脚本调用时已按目标 Worker 名覆盖，日志中不应出现 `Failed to match Worker name`。

> 部署时记得：**Wrangler secret 不会从一个 Worker 继承到另一个 Worker**。区域 Worker 也走同一套门禁，
> 所以每个 Worker 都要设置同样的 `RELAY_COLAMS`、按需 `RELAY_TOKEN`。非 secret 的 `vars` 会由脚本从 `wrangler.jsonc` 复制。

~~~bash
# 每个 Worker（gateway、region-us、region-sg）各执行一次；$KEY 例如 RELAY_COLAMS
npx wrangler secret put RELAY_COLAMS --config .wrangler/worker-configs/gateway.json
npx wrangler secret put RELAY_COLAMS --config .wrangler/worker-configs/region-us.json
# 也可以批量：npx wrangler secret bulk <json-or-.env 文件> --config <上述配置路径>
~~~

### 验收 placement

> 快速判定区域路由是否启用：`/healthz?region=nope` 应返回 `400 unknown_region`。若它仍返回 `200 {"ok":true}`，且 `/healthz?region=us` 没有 `cf-placement` 响应头，说明线上网关缺少 `RELAY_REGION_ROUTES` / 区域 Service Binding（常见于只执行了普通 `wrangler deploy`，`?region=` 会被静默忽略）；请按上文 `npm run deploy:worker` 重新部署。2026-12-28 的一次线上排查记录见 [docs/区域出口排查记录-2026-12-28.md](docs/区域出口排查记录-2026-12-28.md)。

1. 用 `/healthz?region=us` 验证请求确实到了区域 Worker——响应头的 `cf-placement` 应为 `remote-<机房>`（`local-<机房>` 表示没有走远）：

~~~bash
curl -sS -D - -o /dev/null -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<网关>/healthz?region=us" | grep -i '^cf-placement:'
~~~

2. 打开调试路由（默认关闭）：在 `wrangler.jsonc` 的 `vars` 里临时配置一个通用出网探针（地址由部署方自行提供，不内置任何第三方站点），并开启调试路由后重新 `npm run deploy:worker`（vars 会复制到每个 Worker）：

~~~jsonc
"vars": {
  "RELAY_DEBUG_ENABLED": "true",
  "RELAY_EGRESS_CHECK_URL": "https://<probe-host>/<probe-path>",
  "RELAY_EGRESS_CHECK_METHOD": "GET"
}
~~~

调试路由仍需 `X-Relay-Colams`（不在豁免路径内）；未配置 `RELAY_EGRESS_CHECK_URL` 时该路由返回 404：

~~~bash
curl -sS -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<网关>/debug/egress?region=us"
# -> 原样返回所配置探针的响应，用其返回的地区/出口信息验收
~~~

3. 最终用 `wss://<网关>/tunnel?region=us` 真建隧道到实际目标，并在目标侧或通过通用探针确认出网地区符合预期。
   `placement` 只是 hint，不是出口国家保证；`cf-placement` 和探针返回的地区信息都要看，并跨几分钟重复验证。
4. 如果启用了 `RELAY_ALLOWED_HOSTS` 白名单，记得把实际目标域名加进去（后缀匹配覆盖其子域）。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `RELAY_COLAMS` | 否 | `colams` | 除豁免路径外的所有 HTTP 请求与 WebSocket Upgrade 必须带 `X-Relay-Colams: <值>`，否则 403。空白值视为配置错误；建议用部署平台 Secret 设成随机值。 |
| `RELAY_TOKEN` | 否 | 未设置 | 可选。非空且不含空白即可（没有最小长度）。设置后 `/tunnel` 升级还必须带 `Authorization: Bearer <RELAY_TOKEN>`；不设置则跳过 Bearer 校验，只有 colams 门禁。 |
| `RELAY_ALLOWED_HOSTS` | 否 | 允许所有合法域名 | 逗号分隔的域名**后缀**；`example.com` 同时匹配 `example.com` 与 `*.example.com`；也接受 `.example.com` / `*.example.com`。不接受 IP 字面量。**不设置（或设为 `*` / 空值）时允许所有合法域名**；设置具体清单时只允许清单内的域名及其子域。 |
| `RELAY_ALLOWED_PORTS` | 否 | `443,80` | 逗号分隔的目标端口（1–65535 的整数）。 |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error` / `silent`。 |
| `RELAY_DOCS_ENABLED` | 否 | `true` | 是否提供 Worker 文档入口（`/api-json`、`/api`、`/doc.html`）；`false` 时这些路径返回 404。 |
| `RELAY_DEBUG_ENABLED` | 否 | `false` | 开启 `/debug/egress` 诊断路由（仍需 `X-Relay-Colams` 且已配置 `RELAY_EGRESS_CHECK_URL`），用于验收 placement 出网地区；生产建议关闭。 |
| `RELAY_EGRESS_CHECK_URL` | 否 | 未设置 | `/debug/egress` 使用的通用出网探针地址（http/https，由部署方自行提供；未设置时该路由返回 404）。 |
| `RELAY_EGRESS_CHECK_METHOD` | 否 | `GET` | 通用出网探针的请求方法，只能是 `GET` 或 `POST`。 |
| `RELAY_REGION_PARAM` | 否 | `region` | 选择区域的查询参数名；由 `worker-configs.mjs` 写入网关 vars。 |
| `RELAY_REGION_ROUTES` | 否 | 未设置 | JSON 对象（区域 id → Service Binding 名）；未设置 / `{}` 表示没有区域可路由，全部本地执行。由生成脚本写入网关 vars。 |

**最小配置**：只设 `RELAY_COLAMS=<随机值>` 即可；请求带 `X-Relay-Colams: <同样的值>`。默认 `colams` 很弱，只适合当过滤误扫的门槛。

> 客户端注意：`RELAY_TOKEN` 只有 relay 侧设置时才需要同步填到客户端；留空时请求不带 `Authorization`。客户端读取的 `RELAY_COLAMS` 必须与 relay 一致。

非法配置会返回 500 `config_error`（错误信息不包含环境变量的值）。日志里出现 `HOST_NOT_ALLOWED` 时，日志中的 `host` 可以用来按实际流量补 `RELAY_ALLOWED_HOSTS` 清单。

## HTTP 路由与文档入口

| 请求 | 行为 |
| --- | --- |
| `GET /healthz` | `200 {"ok":true}`；无需 `X-Relay-Colams`。 |
| `GET /api-json` | OpenAPI 3.0 JSON（文档开启时）。 |
| `GET /api`、`GET /doc.html` | 最小 HTML 文档页（文档开启时）。 |
| `/debug/egress` | `RELAY_DEBUG_ENABLED=true` 且配置了 `RELAY_EGRESS_CHECK_URL` 时，向探针发起请求并原样返回响应；需 `X-Relay-Colams`，不在豁免路径内；否则 404。 |
| 除 `/healthz`、`/api`、`/api-json`、`/doc.html` 外的 HTTP（含未知路径和 Upgrade） | 先过 `X-Relay-Colams`；缺失/错误 → `403 {"error":"colams_required"}`。 |
| `GET /tunnel` 且带 WebSocket Upgrade | 先过 colams；设置了 `RELAY_TOKEN` 时再校验 `Authorization: Bearer <token>`（失败 401，带 `WWW-Authenticate: Bearer`）；通过后由隧道状态机接管。 |
| `/tunnel` 的普通 HTTP 请求 | `426 {"error":"upgrade_required"}`，响应带 `Upgrade: websocket`。 |

`X-Relay-Colams` **豁免**的路径：`/healthz`、`/api`、`/api-json`、`/doc.html`。

- Worker 只提供最小文档；`RELAY_DOCS_ENABLED=false` 时这些文档路径返回 404。
- OpenAPI 里声明了 `relay-token` HTTP Bearer securityScheme；`X-Relay-Colams` 没有作为 securityScheme 建模。
- 普通 HTTP 请求 `/tunnel` 时，带对 `X-Relay-Colams` 才会得到 426；真正调用请使用 WebSocket 客户端，按下方「隧道协议（统一多路复用）」的握手流程进行。

## 隧道协议（统一多路复用）

完整定义与错误语义见 [docs/统一多路复用隧道协议.md](docs/统一多路复用隧道协议.md)。当前只有这一套协议，不再区分 v1 / v2。

一条 WebSocket 可以同时承载多条目标 TCP 流。升级与鉴权不变：

~~~text
1. 带 X-Relay-Colams: <值>（设置了 RELAY_TOKEN 时再带 Authorization: Bearer <值>）完成 WebSocket Upgrade；可带 ?region=us
2. client 发文本帧：{"type":"open","id":1,"host":"example.com","port":443}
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
| `DNS_FAILED` | DNS 失败、超时或空结果（结果超过上限时按 IPv4/IPv6 交替保留并截断，不会因此报错） |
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
| `dns_too_many_addresses` | warn | `addresses`, `addressCount`, `uniqueAddressCount`, `maxAddressesPerHost`, `selected` | 结果超过上限；已校验全部结果为公网，按 IPv4/IPv6 交替保留并截断到上限 |
| `private_address_rejected` | warn | `addresses`（完整解析结果）, `blocked`，`addressCount`, `durationMs` | 触发 `PRIVATE_ADDRESS`；`addresses` 里就是 relay 实际拿到的 IP |
| `connect_attempt_failed` | debug | `address`, `attempt`, `attemptCount`, `timeoutMs`, `durationMs`, `code`, `message` | 单个地址连接失败 |
| `connect_attempts_exhausted` | warn | `attemptCount`, `addressCount`, `lastCode`, `lastMessage`, `durationMs` | 所有地址都试完，随后发 `CONNECT_TIMEOUT` / `CONNECT_FAILED` |
| `connect_ok` | info | `address`, `attempt`, `attemptCount`, `durationMs` | 连上目标，带实际选中的地址 |
| `stream_error` / `connection_error` | warn | `code`, `message` | 流级错误（带 `stream`）/ 连接级错误 |

> 排查 `PRIVATE_ADDRESS`：看 `private_address_rejected.addresses` 与 `blocked`，那是 relay 侧 DNS 实际返回的全部结果（含 family）。

### 资源限制与行为（`src/shared/config.ts` 的 `LIMITS`）

| 项目 | 值 |
| --- | --- |
| Upgrade → 第一条通过校验的 `open` 超时 | 10s |
| 每条流 `open` → TCP 连接成功的预算 | 15s（多 IP 共享；IPv4 与 IPv6 双通道并行拨号 Happy Eyeballs，任一通道连通即用；每条通道首个地址 60% 预算、其余平分剩余） |
| 最大单个 payload / 文本控制帧 | 32 KiB；target→client 的 payload 也按 32 KiB 切片 |
| 每条连接活动流上限 | 64（`opening` + `open`） |
| client → 目标待写队列（整条连接共享） | 1 MiB（`wsHighWaterBytes`）；超出只对触发的流发 `BACKPRESSURE` 并结束该流 |
| DNS 结果尝试上限 | 16（结果超限时先校验全部结果为公网，再按 IPv4/IPv6 交替保留并截断到上限，不报 `DNS_FAILED`） |
| 心跳 | Workers 版无 `ws.ping/pong`，不定义应用层心跳；断线后重连并重新 `open` |

SSRF 关键点：先对**所有** DNS 结果做 `isPublicAddress`；任一不通过就整条流拒绝；随后用已校验的 **IP**（不再 hostname）调用连接，避免二次解析。host 规范化用 `domainToASCII`，并先拒绝 `/ : ? @` 等 URL 分隔字符与 IP 字面量。

客户端协议说明见 [docs/客户端统一协议改造.md](docs/客户端统一协议改造.md)（`relay-desktop` 已实现统一多路复用协议）；接入方修改清单见 [docs/接入方修改文档.md](docs/接入方修改文档.md)。
