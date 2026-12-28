# Relay 服务端优化方案（供评估）

> 适用范围：Koyeb relay 服务端（`wss://colams.us.ci/tunnel`），本仓库不含服务端源码，本文只给出契约层与部署层的设计建议，供服务端侧评估。
> 对应客户端实现：`src/local-proxy/local-proxy.ts`、`src/local-proxy/relay-tunnel.ts`、`protocol-v1.json`。

## 1. 问题与实测证据

客户端已完成「建连并发配额（默认 10）+ 预热 WS 池（默认 6，TTL 8s）」优化，20 路并发 CONNECT 成功率从 16/20（29.9s）提升到 20/20（5.28s），YouTube 视频页的中继错误从约 50 条降到 1 条。**但视频分片 403 仍会间歇出现**，根因在服务端出口 IP 轮换，客户端无法单独根治。

| 实测项 | 结果 | 说明 |
| --- | --- | --- |
| 连续 6 次经 relay 查询出口 IP | 5 个不同 IP（`104.28.156.209` / `163.84` / `163.52` / `160.186` / `166.52`） | 每条 WS/出站连接可能落到不同出口 |
| 单次视频页 `videoplayback` 403 | 曾复现 12 次，URL 同时含 `ip=60.6.11.54` 与 `ip=38.39.9.77` | YouTube 签名 URL 绑定 `ip=`，换出口即 403 |
| 上游代理 `127.0.0.1:6924` 出口 IP | 6/6 一致 `27.40.77.34` | 出口稳定，但无法访问 YouTube |
| 上游直连 YouTube 相关域名 | `www.youtube.com` / `i.ytimg.com` `ECONNRESET`；`googlevideo.com` / `youtubei.googleapis.com` `502` | 「把 YouTube 绕过 relay 走上游」不可行 |
| `colams.us.ci` DNS | `104.21.46.109`、`172.67.138.57`（Cloudflare） | 客户端 IP pinning 无效，TLS 在 Cloudflare 终止，源站实例由边缘选择 |

结论：**出口 IP 稳定性必须由 relay 服务端保证**。

---

## 2. 方案 A：按客户端会话固定出口 IP（推荐，根治 403）

### 2.1 目标

同一 `colams` 客户端会话内的所有出站 TCP 连接，使用同一个公网出口 IP；且该 IP 在会话存活期间（含重连）保持不变。这样 `videoplayback` 签名 URL 中的 `ip=` 与实际出口一致，403 消失。

### 2.2 可选实现路径

| 方案 | 做法 | 优点 | 风险 / 成本 |
| --- | --- | --- | --- |
| **A1 单出口绑定（最简）** | Koyeb 服务只保留 1 个实例 / 1 个静态出口 IP，出站 socket 绑定该 IP（`bind` 或 NAT 固定） | 改动最小，协议零变化，立即生效 | 单点容量与可用性；并发高时容易成为瓶颈 |
| **A2 会话一致性哈希（推荐）** | 以 `x-relay-colams`（`protocol-v1.json` 的 `colamsHeader`）为 key，对出口 IP 列表做一致性哈希（如 rendezvous hashing），同一 colams 始终路由到同一出口节点 | 可水平扩容，客户端无需改动，兼容协议 v1 | 需要出口节点间路由/转发或按出口分组部署；节点扩缩容时少量会话迁移 |
| **A3 出口权重 + 粘性 TTL** | 在 A2 基础上为 `(colams → egress)` 映射加粘性缓存（如 30~60min），节点重启后仍从共享存储恢复映射 | 重连/滚动发布不换 IP | 需要共享存储（Redis 等）与过期清理 |

### 2.3 协议兼容性与客户端配合

- **协议 v1 完全兼容**：`colams` 已在 WebSocket 升级请求的 `x-relay-colams` 头中传递（`protocol-v1.json`：`colamsHeader: "x-relay-colams"`、`defaultColams: "colams"`），客户端当前配置 `relay.colams` 已可用于会话标识。
- 客户端需要保证的是**会话标识稳定**：目前 `createLocalProxyService()` 从 `resolveNetworkSettings()` 读取 `relay.colams`，只要配置不变，每次重连携带同一个值即可；若希望同一用户跨设备/跨重启稳定，可将 `colams` 由登录态或设备 ID 派生。
- 若服务端希望更细粒度（例如同一 colams 下多个浏览器 tab 互不干扰），可在 `connect` 帧扩展可选 `sessionId` 字段；旧客户端不传时回退到 `colams`，保持向后兼容。

### 2.4 验收标准

1. 同一客户端连续发起 ≥ 10 条 `CONNECT`（间隔覆盖 1~60s），经 `ipinfo.io/ip` 查询出口 IP **全部一致**。
2. 播放 YouTube 视频 ≥ 5 分钟（含多次拖动进度条、切换清晰度），`videoplayback` 403 次数 = **0**。
3. 客户端重启后（相同 `colams`）出口 IP 仍与重启前一致（A2/A3 目标）。
4. 单会话异常不影响其他 `colams` 会话（隔离性）。

---

## 3. 方案 B：WS 保活帧支持与连接池 TTL 延长

### 3.1 当前限制

`protocol-v1.json` 规定 `handshakeTimeoutMs: 10000`：relay 在 WS 升级完成后等待客户端首帧 `connect` 的超时为 10s。客户端预热池因此只能把空闲 WS 的 TTL 设为 **8000ms**（留 2s 余量），超时即丢弃重拨。也就是说，即使浏览器空闲，客户端也只能保持 8s 的「就绪连接」，每次突发访问仍要付出上游 CONNECT + TLS + WS 升级的握手成本。

同时 `pingIntervalMs: 25000` 用于已连接隧道的心跳，但**尚未进入 connected 状态的池连接不会收到/响应心跳**，因此不能靠现有 ping 延长池寿命。

### 3.2 建议扩展（协议 v1.1，向后兼容）

在 relay 的 `awaiting_connect` 阶段支持 WebSocket 协议层 `ping/pong` 保活，并据此重置等待计时器：

1. **服务端**：WS 升级完成后，对该连接启动 `poolPingIntervalMs`（建议 5000~8000ms，必须 `< handshakeTimeoutMs`）的 WebSocket ping；收到客户端 pong 后重置 `awaiting_connect` 计时器（而不是固定 10s 后无条件关闭）。
2. **客户端**：池内空闲 WS 由 `ws` 库自动回复协议层 pong（默认行为，无需改帧格式）；池 TTL 从 8000ms 提升为可配置值，建议 **30000~60000ms**，并在取用前做一次 `ws.ping()` 健康检查（可选）。
3. **向后兼容**：旧客户端不响应 ping 时，服务端在 `handshakeTimeoutMs` 后照旧关闭，行为与 v1 完全一致；新客户端遇到不支持 ping 保活的旧服务端，TTL 超过 10s 会被服务端关闭，客户端 `takePooledSocket()` 已在取用时校验 `readyState === OPEN` 并丢弃失效连接，不会产生错误。

### 3.3 收益与风险

- **收益**：突发访问（如打开 YouTube 视频页）时池命中率接近 100%，省去每条隧道约 1s 的握手；池连接复用率提高也间接减少 `RELAY_TLS_TIMEOUT` 与 `RELAY_WS_TIMEOUT`。
- **风险**：
  - 空闲 WS 占用服务端文件描述符与内存，需给每个 `colams` 设置池连接数上限（如 8~16）与绝对最大空闲时长（如 5min）。
  - Cloudflare / 中间代理的空闲连接超时通常 60~100s，客户端 TTL 建议不超过 60s，或配合 5~8s 的 ping 保活穿过中间层。
  - 服务端 `handshakeTimeoutMs` 的语义从「绝对超时」变为「无 pong 超时」，需同步更新 `protocol-v1.json` 注释与契约文档（若需严格保持 v1 不变，可新增 `awaitingConnectIdleTimeoutMs` 字段，由 v1.1 客户端协商）。

### 3.4 验收标准

1. 客户端池 TTL 设为 45s、预热池大小 6，空闲 30s 后发起 20 路并发 CONNECT，**全部命中池内 WS**（服务端 WS 升级次数不增加）。
2. 中间层断链后，客户端能在取用时识别 `CLOSED` 并自动重拨，不出现 `ERR_TUNNEL_CONNECTION_FAILED`。
3. 关闭 ping 保活的服务端仍能通过现有全部 12 文件单测。

---

## 4. 长期演进（协议 v2）

若后续要进一步消除「每条 TCP 一条 WS」的固有开销，可评估 v2 多路复用：

- 单条 WS 内以 `streamId + data/fin` 承载多条目标 TCP 流，握手从「每连接一次」降为「每客户端一次」；
- 同会话共享一条 WS，天然固定出口 IP（与方案 A 互补，可作为 A2 的传输层实现）；
- 扩展 UDP 转发，支持 QUIC/HTTP3，避免经 HTTP CONNECT 代理时的 QUIC 回退延迟。

v2 需要双端同步改造，建议先落地方案 A + B 验证收益后再决定是否投入。

---

## 5. 建议实施顺序

1. **方案 A1 或 A2**（服务端固定出口 IP）：收益最大，直接消除 403，协议 v1 零改动或极小改动。
2. **方案 B**（pool ping 保活）：客户端只需放宽 TTL 与配置，重启池命中率大幅提升；可与 A 并行推进。
3. **方案 A3 / v2**：按并发规模与长期需求再评估。
