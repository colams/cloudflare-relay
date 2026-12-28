# Migoo 区域限制 — Cloudflare Workers Placement Hints 实施方案

> 记录时间：2026-12-28  
> 适用仓库：`cloudflare-relay`（Cloudflare Workers 版）  
> 状态：调研完成，待实施

## 0. 结论

1. Migoo 按**服务端看到的出口 IP** 判定地区。改浏览器语言、时区、定位，或伪造 `CF-IPCountry` / `X-Forwarded-For` 等请求头都无效。
2. Cloudflare Workers 默认在离请求入口最近的节点执行，没有“设置出口国家”的开关。但可以用 **Placement Hints** 显式指定执行区域：

   ```jsonc
   "placement": { "region": "aws:us-east-1" }
   ```

   这样 Worker 会跑在“离 `aws:us-east-1` 最近的 Cloudflare 数据中心”，它发起的 `fetch()` 和 `cloudflare:sockets.connect()` 才可能从美国出网。
3. **当前的 `feat/cloudflare-pages` 分支（Pages Advanced mode）不能用这个能力。** Cloudflare Pages 只有自动的 Smart Placement，显式 `region` / `host` 是 Workers 的能力。实施要基于仓库已有的 Workers 版：`origin/feat/cloudflare-workers`（`src/worker/` + 带 `main` 的 `wrangler.jsonc`）。
4. Placement Hints 只是“提示”，不保证绝对固定。最终以 Migoo `ip-region` 接口的 `results.region` 为准；`cf-placement` 头只能证明 Worker 实际在哪个机房执行。
5. 要用 `https://us.migoo.ai/beeai/api/v1/auth/ip-region` 的返回值做验收：只有 `results.region` 变为 Migoo 放行的地区才算成功（实测 CN、HK 都被拦；美国、新加坡是待验证候选）。

## 1. Migoo 的地区判定

### 1.1 前端如何判定

`https://migoo.ai/` 的页面脚本会先 POST：

```http
POST https://us.migoo.ai/beeai/api/v1/auth/ip-region
Content-Type: application/json

{}
```

成功响应（2026-12-28 实测）：

```json
{"code":0,"message":"success","results":{"region":"CN","cid":"SG"}}
```

要点：

- 接口是 **POST**，不传 body 也可以；GET 会返回 404。
- `results.region` 是 Migoo 判定的地区（两位国家/地区码）；**它才是地区放行的判断依据**。
- `results.cid`（这次返回 `SG`）是前端选择 `sg.` / `us.` 集群用的，不是“可用地区”的判定值，不要拿它当验收依据。
- `/region-blocked` 本身是 200 的前端页面，直连和经代理拿到的 HTML 完全一致；区域拦截是页面 JS 拿到 `ip-region` 结果之后跳转的，所以不能用页面 HTTP 状态码验收。

### 1.2 实测证据（2026-12-28）

| 请求路径 | `results.region` | 结果 |
| --- | --- | --- |
| 本机直连 | `CN` | 被拦 |
| 经 `127.0.0.1:7890`（当前中继/代理出口，香港） | `HK` | 被拦 |
| 直连并附加 `CF-IPCountry: US`、`X-Forwarded-For: 8.8.8.8`、`CF-Connecting-IP: 8.8.8.8` | `CN` | 无效，仍被拦 |

结论：必须换成 Migoo 认为在支持地区的**真实出口 IP**；只改请求头、语言、时区、定位都没有用。

### 1.3 与 Cloudflare `cloudflare:sockets` 的兼容性

- Workers 版中继的 `connect` 走 `cloudflare:sockets.connect()`（见 `src/worker/tcp.ts`）。它不能连接 Cloudflare 自己的 IP 段；目标若在 Cloudflare 后面，就要另做 HTTP 反向代理方案。
- 截至记录时，`us.migoo.ai` 的 DNS 是 `us.migoo.ai → us.dr-wan.migoo.ai → … → 147.136.133.194`，不是 Cloudflare IP 段；`cloudflare:sockets` 的路径可用。DNS 可能变，实施前用 `dig +short us.migoo.ai` 复查；**按域名做白名单，不要硬编码 IP**。
- 若把 `RELAY_ALLOWED_HOSTS` 设成白名单，加入 `migoo.ai` 即可覆盖 `migoo.ai`、`us.migoo.ai`、`sg.migoo.ai`、`cache-media-us.migoo.ai` 等子域（`src/host-policy.ts` 的后缀匹配包含子域）。

## 2. Cloudflare 侧的限制与 Placement Hints

### 2.1 为什么默认不行

- 默认情况下，Workers / Pages Functions 在离请求入口最近的数据中心运行；从国内或香港入口进入，执行和出网自然也在附近，仍会被 Migoo 判成 CN / HK。
- `request.cf.colo` 是**请求入口**的机房，不是 Worker 实际执行的机房。启用 placement 后，实际位置要看响应的 `cf-placement` 头：`remote-<COLO>` 表示经过 placement 跳转，`local-<COLO>` 表示仍在入口机房。
- `placement.mode = "smart"` 是让 Cloudflare 根据流量自行学习放置位置，不能指定美国；不适合本需求。

### 2.2 Placement Hints 的正确用法

在 wrangler 配置里加（与 `mode` / `host` / `hostname` 互斥，只能选一种）：

```jsonc
{
  "placement": {
    "region": "aws:us-east-1"
  }
}
```

支持的书写格式是 `{provider}:{region}`，例如 `aws:us-east-1`、`aws:us-west-2`、`gcp:us-east4`、`azure:eastus`。Cloudflare 会把它映射到离该云区域最近的自家数据中心；它并不是在 AWS 里执行。

使用时的注意事项：

- **只作用于默认入口的 `fetch()` handler**；RPC、named entrypoint、`scheduled()` 不受影响。当前 Worker 的 `/healthz`、`/tunnel` WebSocket 升级都在默认 `fetch()` 内，符合条件。
- `ctx.props` 不会跨远程跳转发；如果以后代码用到 `ctx.props`，改从请求头或 body 传。
- 流量特别大时 Cloudflare 可能把实例分散到多个位置；文档说明这是 hint，不是硬保证。
- 部署后 Cloudflare 在响应上加 `cf-placement` 头。用 `curl -i` 查看；不要用 `request.cf.colo` 判断 placement 是否生效。
- 本仓库 `wrangler@4.177.0` 的配置校验接受上面的写法（已用 `wrangler deploy --dry-run` 验证；也接受可选的 `"mode": "targeted"`）。**不要**同时写 `"mode": "smart"` 和 `region`，两者互斥。
- 用 workers.dev 或自定义域名访问时，都可以用 `curl -D -` 查看 `cf-placement` 响应头。

官方文档：<https://developers.cloudflare.com/workers/configuration/placement/>

### 2.3 为什么不能用当前的 Pages 分支

- 当前 `feat/cloudflare-pages` 是 Pages Advanced mode：入口 `src/pages/index.ts`，`wrangler.jsonc` 里只有 `pages_build_output_dir`，没有 `main`。
- Cloudflare Pages 文档只提供 **Smart Placement**（定时分析、自动放置）；它明确写到显式的 region / host placement 是 Cloudflare Workers 的能力。
- 所以不要在 `scripts/build-pages.mjs` 里给临时打包配置加 `placement.region` 来碰运气；Pages 不会按 Workers 的 Placement Hints 执行。
- 仓库已有可用的 Workers 基线：`origin/feat/cloudflare-workers`（当前为 `d7316f6`），入口 `src/worker/index.ts`，配置 `wrangler.jsonc` 带 `main`、`observability`。实施从这个分支切出，或把它的 Worker 文件并进你的工作分支。

官方文档：<https://developers.cloudflare.com/pages/functions/smart-placement/>

## 3. 中继服务中的落地方案（最小闭环）

### 3.1 先做独立 Worker，不动现有 Pages 中继

推荐新建一个专用 Worker（示例名 `cloudflare-relay-us`），只验证 Migoo 这条链路；验证通过后再决定是否把它当作正式中继地址。不要直接在线上改现有中继。

1. 从 Workers 分支切工作分支（如需保留当前工作，用 worktree / 新分支）：

   ```bash
   git fetch origin
   git switch -c feat/migoo-placement-us origin/feat/cloudflare-workers
   ```

2. 修改 `wrangler.jsonc`。基于 Workers 分支原配置，只需新增 `placement`；如果要另起名字，还要改 `name`：

   ```jsonc
   {
     "$schema": "node_modules/wrangler/config-schema.json",
     "name": "cloudflare-relay-us",
     "main": "src/worker/index.ts",
     "compatibility_date": "2026-12-23",
     "observability": { "enabled": true },
     "placement": { "region": "aws:us-east-1" }
   }
   ```

   - 若沿用原 Worker 的名字/部署位置，保留原来的 `name`，只加 `placement`。
   - 只改配置，**不改协议、不改 `src/worker/` 的隧道代码**：WS upgrade 与后续 `cloudflare:sockets.connect()` 都在这个 Worker 中执行。

3. 这个新 Worker 需要重新设置自己的 secret（不是复制旧 Worker）：`RELAY_COLAMS` 必填，`RELAY_TOKEN` 按需。客户端必须用同一个 `X-Relay-Colams` 值；否则会 403。

4. 如果启用了 `RELAY_ALLOWED_HOSTS`，把 `migoo.ai` 加进去（后缀匹配会覆盖所有子域，包含 `us.migoo.ai` 和 `cache-media-us.migoo.ai`）。

5. 在 Workers 分支上先跑 `npm run typecheck:worker`、`npm run test:worker`、`npm run build:worker`，通过后 `npm run deploy:worker`（或 `npx wrangler deploy`）。

6. 客户端/桌面端把 `relayWsUrl`（环境变量 `RELAY_WS_URL` 或界面里的中继地址）改成新 Worker 的 `wss://<名字>.<子域>.workers.dev/tunnel`（或自定义域名），并保持 `走本地代理` + `走 Koyeb 中继` 的开关组合。**不需要改协议或客户端代码**。

   > 注意：当前桌面端只有一份全局 `relayWsUrl`。切到这个 Worker 后，所有走中继的流量都会从美国节点出，不只是 Migoo。若只想让 Migoo 走美国，需要额外做按目标 host 的 relay 分流，这不在本方案的配置级改动范围内。

### 3.2 建议加一个受门禁的诊断路由（可临时加）

为了不靠猜判断 placement 是否生效，可在 `src/worker/app.ts` 的默认 `fetch()` 里加一个需要 `X-Relay-Colams` 的只读路由（它不在 `isColamsExemptPath` 的豁免名单里，不能裸奔）：

```ts
if (pathname === '/debug/egress/migoo') {
  const upstream = await fetch('https://us.migoo.ai/beeai/api/v1/auth/ip-region', {
    method: 'POST',
  });
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
```

- 调用：`curl -H "X-Relay-Colams: $RELAY_COLAMS" https://$WORKER/debug/egress/migoo`。
- 返回体里的 `results.region` 就是 Worker 实际出网被 Migoo 看到的结果；如果还是 CN / HK，就说明配置的 placement region 没起作用。
- 这个路由只用于验收，生产可删掉或加 `RELAY_DEBUG_ENABLED` 类似的开关；不要记录 `RELAY_COLAMS` / token。

### 3.3 验收步骤

部署后按下面顺序看结果：

```bash
# 1) 看 placement 是否真的发生：Cf-Placement 应为 remote-<COLO>（不是 local-...）
curl -sS -D - -o /dev/null \
  -H "X-Relay-Colams: $RELAY_COLAMS" \
  https://$WORKER/healthz | grep -i '^cf-placement:'

# 2) 看 Migoo 的 ip-region 实际返回（需要上面的诊断路由，或走实际隧道验证）
curl -sS -X POST -H "X-Relay-Colams: $RELAY_COLAMS" \
  https://$WORKER/debug/egress/migoo
# 期望：{"code":0,"message":"success","results":{"region":"<允许地区>",...}}，不是 CN / HK
```

完整验收标准（建议至少重复 5 次，跨几分钟）：

- [ ] `cf-placement` 以 `remote-` 开头，且是离 `aws:us-east-1` 近的机房（具体 3 字母机场码以实际为准）。
- [ ] `ip-region` 的 `results.region` 不是 CN / HK，而是 Migoo 实际放行的地区（美国 / 新加坡是候选，必须先测）。
- [ ] 走 `/tunnel` 真实隧道建立到 `us.migoo.ai:443` 后，浏览器 `https://migoo.ai/` 不再跳 `/region-blocked`。**只测 `fetch` 诊断 route 不算完成**：Placement 文档只明确约束默认 `fetch()` handler，升级后的 WebSocket / `cloudflare:sockets` 要实测。
- [ ] 关掉旧连接并新开浏览器（清 `migoo.ai` 站点数据，避免旧 localStorage `migoo:cid` / 缓存影响判断）。

### 3.4 如果结果不对，按这个顺序排查

| 现象 | 先看什么 |
| --- | --- |
| 没有 `cf-placement` 头 / 是 `local-...` | 是否真的部署到了 Worker 版（不是 Pages）；`placement.region` 是否放进 Worker 的 `wrangler.jsonc` 并重新 deploy；等一会儿重试。 |
| `remote-...` 但 `results.region` 仍是 CN / HK | placement 生效了，但该 CF 机房的出口仍被 Migoo 判为受限；换 `aws:us-west-2`、`gcp:us-east4`、`azure:eastus` 逐个实测；也要考虑 Cloudflare 出口 IP 的 GeoIP 不一定是美国。 |
| 页面仍跳 `/region-blocked`，但 `ip-region` 已是允许地区 | 浏览器缓存 / Service Worker / localStorage；用无痕窗口并清站点数据；确认浏览器确实走的是新 relay，而不是旧 URL / 旧进程。 |
| `/tunnel` 的 connect 失败 | 检查 `RELAY_ALLOWED_HOSTS` 是否包含 `migoo.ai`、`RELAY_COLAMS` 是否一致；确认 `us.migoo.ai` 当前未解析到 Cloudflare IP 段（`cloudflare:sockets` 不能连 CF IP 段）。 |

### 3.5 回退

- 只改配置：把客户端 `relayWsUrl` 改回原来的中继地址；或移除 Worker 的 `placement` 后 redeploy。
- 协议、认证、桌面端代码均不用回滚；这是纯部署配置变更。

## 4. 风险与注意事项

- Placement Hints 是“最近指定云区域的机房”，不是严格的“固定美国出口 IP”保证；Cloudflare 在极高流量时可能分散实例。
- 出口 IP 的 GeoIP 与机房位置不是一回事，最终以 Migoo 的 `ip-region` 结果为准。
- Migoo 可能随时调整地区名单或风控；这是对“地区判定”的适配，不是永久协议。上线前确认其服务条款允许这种访问方式，风险自负。
- 不要把 `CF-IPCountry` 等头当解决方案：已实测无效，Cloudflare 入站也会覆盖这类头。
- 若之后想只给 Migoo 做美国出口，需要桌面端/代理端按目标 host 选择 relay；现在全局一个 `relayWsUrl`，本方案会把所有中继流量一起带到美国节点。

## 5. 参考与相关文件

- Cloudflare Workers Placement：<https://developers.cloudflare.com/workers/configuration/placement/>
- Cloudflare Pages Smart Placement（为什么 Pages 不行）：<https://developers.cloudflare.com/pages/functions/smart-placement/>
- 本仓库 Workers 版入口：`src/worker/index.ts`，路由 `src/worker/app.ts`，TCP `src/worker/tcp.ts`，配置 `wrangler.jsonc`；Pages 版：`src/pages/index.ts`、`scripts/build-pages.mjs`
- `origin/feat/cloudflare-workers`（`d7316f6`）：现有 Workers 版基线；本分支 `feat/cloudflare-pages` 是 Pages Advanced mode

---

实施时建议先做 3.1 + 3.3；3.2 的诊断路由是辅助排查，最后按是否保留验收路由再决定。
