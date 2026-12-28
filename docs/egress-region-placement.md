# 通用出口地区探测 — Cloudflare Workers Placement Hints 说明

> 更新：2026-12-28  
> 适用：本仓库的 Cloudflare Workers 版（`src/worker/`）；不针对任何特定目标站点或服务。

## 0. 结论

1. 目标服务通常按**服务端看到的出口 IP** 判定地区。改浏览器语言、时区、定位，或伪造 `CF-IPCountry` / `X-Forwarded-For` 等请求头通常无效。
2. Cloudflare Workers 默认在离请求入口最近的节点执行，没有“设置出口国家”的开关。可以用 **Placement Hints** 指定执行区域：

   ```jsonc
   "placement": { "region": "aws:us-east-1" }
   ```

   这样 Worker 会跑在“离指定云区域最近的 Cloudflare 数据中心”，它发起的 `fetch()` 与 `cloudflare:sockets.connect()` 才可能从该区域附近出网。
3. **Pages Advanced mode 不能使用这个能力。** Cloudflare Pages 只提供自动的 Smart Placement；显式 `region` / `host` placement 是 Workers 的能力。
4. Placement Hints 只是“提示”，不保证固定出口。实际效果以通用出网探针或目标侧观测为准；`cf-placement` 头只能证明 Worker 实际在哪个机房执行。
5. 探针地址不硬编码在代码中，由部署方通过 `RELAY_EGRESS_CHECK_URL`（可选 `RELAY_EGRESS_CHECK_METHOD`）配置，详见 README「环境变量」与「验收 placement」。

## 1. 区域路由与 Placement Hints

### 1.1 为什么默认不行

- 默认情况下，Workers 在离请求入口最近的数据中心运行，执行与出网也在入口附近；从入口地区无法到达期望区域时，需要靠 placement。
- `request.cf.colo` 是**请求入口**的机房，不是 Worker 实际执行的机房。启用 placement 后，实际位置看响应的 `cf-placement` 头：`remote-<COLO>` 表示经过 placement 跳转，`local-<COLO>` 表示仍在入口机房。
- `placement.mode = "smart"` 让 Cloudflare 根据流量自行学习放置位置，不能指定区域。

### 1.2 配置方式

在 `relay-regions.json` 的 `regions.<id>.placement` 中写入 placement（脚本会合并进对应区域 Worker 的 wrangler 配置）：

```json
{
  "param": "region",
  "regions": {
    "us": { "placement": { "region": "aws:us-east-1" } },
    "sg": { "placement": { "region": "aws:ap-southeast-1" } }
  }
}
```

支持的写法是 `{provider}:{region}`，例如 `aws:us-east-1`、`aws:us-west-2`、`gcp:us-east4`、`azure:eastus`；也接受字符串简写。Cloudflare 会把它映射到离该云区域最近的自家数据中心，并非在该云里执行。

注意事项：

- **只作用于默认入口的 `fetch()` handler**；RPC、named entrypoint、`scheduled()` 不受影响。
- `ctx.props` 不会跨远程跳转发；需要跨跳传递时改用请求头或 body。
- 流量很大时 Cloudflare 可能把实例分散到多个位置；placement 是 hint，不是硬保证。
- 不要同时写 `"mode": "smart"` 与 `region`，两者互斥。
- 部署后用 `curl -D -` 查看 `cf-placement` 响应头，不要用 `request.cf.colo` 判断 placement 是否生效。

官方文档：<https://developers.cloudflare.com/workers/configuration/placement/>

### 1.3 与 `cloudflare:sockets` 的关系

- 本仓库 Worker 版中继的 `connect` 走 `cloudflare:sockets.connect()`（见 `src/worker/tcp.ts`）。它不能连接 Cloudflare 自己的 IP 段；目标若在 Cloudflare 后面，就要另做 HTTP 反向代理方案。
- 按域名做 `RELAY_ALLOWED_HOSTS` 白名单，不要硬编码 IP；目标 DNS 变化时以实际解析结果为准。
- 使用真实隧道做验收，不要只验证 `fetch` 探针：Placement 文档只明确约束默认 `fetch()` handler，升级后的 WebSocket / `cloudflare:sockets` 也要实测。

## 2. 服务端落地方案

### 2.1 生成与部署

1. 按实际需要编辑 `relay-regions.json`：`param` 是查询参数名（默认 `region`）；`regions` 中每个 id 对应一个区域 Worker。`workerName` 可选，默认 `<wrangler.jsonc 的 name>-<id>`。
2. 执行 `npm run worker:config` 生成 `.wrangler/worker-configs/{gateway,region-<id>}.json`；`npm run build:worker` 会对每个 Worker 执行 `wrangler deploy --dry-run`；`npm run deploy:worker` 在本地先部署区域 Worker 再部署网关，`npm run deploy:regions` 只部署区域 Worker。
   - **首次**先在本机（已 `wrangler login`）执行 `npm run deploy:worker` 创建 `colams-us` / `colams-sg` 与带 Service Binding 的网关；之后区域 Worker 有更新时执行 `npm run deploy:regions`。
   - Workers Builds 的 Git 集成一个项目只能部署它绑定的 Worker（注入 `WRANGLER_CI_MATCH_TAG`，Wrangler 会校验目标 Worker 存在且匹配）：`npm run deploy:worker` 在该环境只部署网关 `colams`，不要指望 Git 构建创建区域 Worker。需要的话可为区域 Worker 各建独立 Builds 项目。
   - 脚本在每次调用 Wrangler 时按目标名覆盖 `WRANGLER_CI_OVERRIDE_NAME`（区域用 `colams-us` / `colams-sg`，网关用 `colams`），避免区域 Worker 被强制改名为网关后报 `10143`。
3. **Wrangler secret 不会跨 Worker 继承**：每个 Worker 都要单独设置相同的 `RELAY_COLAMS`、按需设置 `RELAY_TOKEN`。非 secret 的 `vars` 会从 `wrangler.jsonc` 复制到每个 Worker 的生成配置中。
4. 网关不配置 placement，负责按 `?region=<id>` 原样转发升级请求到对应区域 Worker 的 Service Binding；区域 Worker 的 `workers_dev` 与 `preview_urls` 由脚本关闭，只通过网关访问。
5. 客户端只在需要指定地区的连接上带 `?region=<id>`，不要把区域拼进全局唯一的 `relayWsUrl`；服务端不会按目标 host 自动选区域。

### 2.2 通用出网探针（`/debug/egress`）

为了不靠猜判断 placement 是否生效，Worker 提供一个**可选的通用诊断路由**。它不内置任何第三方地址：

- 环境变量 `RELAY_DEBUG_ENABLED=true` 开启调试路由（默认关闭，生产建议关闭）；
- 环境变量 `RELAY_EGRESS_CHECK_URL` 指定一个返回出口/地区信息的 http(s) 地址（未设置时 `/debug/egress` 返回 404）；
- 环境变量 `RELAY_EGRESS_CHECK_METHOD` 指定探针请求方法，`GET`（默认）或 `POST`。

示例配置（`wrangler.jsonc` 的 `vars`，会复制到每个 Worker）：

```jsonc
"vars": {
  "RELAY_DEBUG_ENABLED": "true",
  "RELAY_EGRESS_CHECK_URL": "https://<probe-host>/<probe-path>",
  "RELAY_EGRESS_CHECK_METHOD": "GET"
}
```

行为：

- 请求 `https://<gateway>/debug/egress?region=<id>` 时，网关转发到区域 Worker，由该 Worker 向配置的探针 URL 发起请求，并原样返回上游状态码、`content-type` 与正文（附 `cache-control: no-store`）。
- `/debug/egress` 不在豁免路径内，必须带正确的 `X-Relay-Colams`；不会在日志或错误响应中记录探针 URL 与凭据。
- 上游请求失败时返回 502 `{"error":"debug_egress_failed"}`，不返回内部异常详情；未开启调试或未配置 URL 时为 404。

### 2.3 验收步骤

```bash
# 1) 看 placement 是否发生：Cf-Placement 应为 remote-<COLO>（不是 local-...）
curl -sS -D - -o /dev/null \
  -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<gateway>/healthz?region=us" | grep -i '^cf-placement:'

# 2) 看通用探针实际返回的出口/地区信息（需先配置 RELAY_EGRESS_CHECK_URL）
curl -sS -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<gateway>/debug/egress?region=us"
```

完整验收标准（建议至少重复 5 次，跨几分钟）：

- [ ] `cf-placement` 以 `remote-` 开头，且是靠近配置区域的机房（具体机房码以实际为准）。
- [ ] `/healthz?region=nope` 返回 `400 unknown_region`；若返回 `200`，说明网关没有启用 `RELAY_REGION_ROUTES`，`?region=` 会被忽略（排查见 [区域出口排查记录-2026-12-28.md](区域出口排查记录-2026-12-28.md)）。
- [ ] `/debug/egress?region=<id>` 返回的出口/地区信息符合预期，而不是入口机房的默认结果。
- [ ] 走 `/tunnel` 真实隧道建立到实际目标后，目标服务侧确认出口地区符合预期；**只测 fetch 探针不算完整验收**。
- [ ] 关掉旧连接并新开客户端（清理旧缓存/旧会话数据），确认走的是新网关与新区域。
- [ ] 关闭调试路由（`RELAY_DEBUG_ENABLED=false`）后 `/debug/egress` 返回 404。

### 2.4 排查

| 现象 | 先看什么 |
| --- | --- |
| 没有 `cf-placement` 头 / 是 `local-...` | 是否部署的是 Workers 版；目标 Worker 的生成配置里是否写入了 `placement` 并已重新 deploy；等待片刻重试。 |
| `?region=us` 无 `cf-placement`，且 `?region=nope` 返回 200（预期 400 `unknown_region`） | 线上网关没有启用区域路由：缺少 `RELAY_REGION_ROUTES` 或区域 Service Binding（常见于只执行了普通 `wrangler deploy`）。确认 `colams` / `colams-us` / `colams-sg` 均已按 2.1 用 `npm run deploy:worker` 部署且网关 Vars/Bindings 完整；详见 [区域出口排查记录-2026-12-28.md](区域出口排查记录-2026-12-28.md)。 |
| `remote-...` 但探针返回仍是入口地区 | placement 已生效，但该机房的出口不在目标地区；换其他 `{provider}:{region}` 逐个实测；也要考虑平台的出口 IP 地理位置判定。 |
| 探针结果符合预期，但目标仍判定受限 | 检查目标侧的判定依据；清理客户端缓存/旧连接；确认实际走的是新网关与新区域，而不是旧 URL 或旧进程。 |
| `/tunnel` 连接失败 | 检查 `RELAY_ALLOWED_HOSTS` 是否包含目标域名、`RELAY_COLAMS` 是否一致；确认目标当前 DNS 未解析到平台不可直连的网段。 |

### 2.5 回退

- 只改配置：把客户端 `relayWsUrl` 改回原来的中继地址；或移除 `relay-regions.json` 中的区域/placement 后重新生成并 deploy。
- 协议、认证与客户端代码无需回滚。

## 3. 风险与注意事项

- Placement Hints 是“最近指定云区域的机房”，不是严格的“固定某国出口 IP”保证；高流量时可能分散实例。
- 出口 IP 的地理位置与机房位置不是一回事，最终以通用探针或目标侧观测为准。
- 目标服务的地区名单或风控可能随时调整；上线前确认其条款允许当前访问方式。
- 不要把 `CF-IPCountry` 等请求头当成解决方案：入站时平台会覆盖这类头，实测通常无效。
- 若只想让部分目标走指定区域，需要在客户端按目标 host 选择带 `?region=<id>` 的连接；现在全局唯一 `relayWsUrl` 会让所有中继流量共用同一地址。
- 探针 URL 可能包含敏感查询参数：只通过部署平台的 secret/环境变量注入，不要提交真实值到仓库；生产环境关闭调试路由。

## 4. 参考与相关文件

- Cloudflare Workers Placement：<https://developers.cloudflare.com/workers/configuration/placement/>
- Cloudflare Pages Smart Placement（为什么 Pages 不行）：<https://developers.cloudflare.com/pages/functions/smart-placement/>
- 本仓库入口：`src/worker.ts`、`src/worker/app.ts`、`src/worker/regions.ts`、`src/worker/tcp.ts`、`src/shared/config.ts`、`scripts/worker-configs.mjs`、`relay-regions.json`、`wrangler.jsonc`、`README.md`
