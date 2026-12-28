# Koyeb / NestJS 服务端：统一多路复用协议改造文档

> 目标：让 `src/server/tunnel-hub.ts` 的 NestJS 版与已实现的 Workers 版使用**同一套**统一多路复用隧道协议（不再区分 v1 / v2）。  
> 协议定义：先读 [统一多路复用隧道协议.md](统一多路复用隧道协议.md)。  
> 更新：2026-12-28

## 0. 范围与前置条件

- 只改 Node / `ws` 的隧道状态机：[src/server/tunnel-hub.ts](../src/server/tunnel-hub.ts) 的 `handleConnection(ws)` 及其辅助函数。
- 不改：`handleUpgrade` 的鉴权、`/tunnel` 的 426 行为、HTTP 路由、`RELAY_MAX_CONNS`（它数的是 WebSocket 连接数）、`src/server/tunnel-hub.ts` 里的 `lookup`/`connectTcp`/`withTimeout`、`src/shared/config.ts` 里已有的 host/port/limits 校验。
- `src/shared/config.ts` 已加入 `maxStreamsPerConnection`（默认 64）；直接复用 `limits.maxStreamsPerConnection`。
- 这项改造是**破坏性协议切换**：旧客户端的 `{"type":"connect"}` 会收到连接级 `INVALID_MESSAGE`（1002）并被关闭。没有旧格式兼容分支。需要客户端按客户端改造文档同步切换。
- 改完后必须运行：`npm run typecheck`、`npm test`。现有 `test/tunnel-hub.spec.ts` 是旧单流协议，需要按第 6 节一起改。

## 1. 要删除/替换的旧状态机字段（`handleConnection` 内）

现在的 `handleConnection(ws)` 把一条 WS 当一条 TCP 流：`phase`、`host`、`port`、`target`、`handshakeTimer`、`heartbeatTimer`、`isAlive`、`clientPaused` 都是连接级单例，而且 `fail()` 会 `ws.close()`。

改成：

```ts
interface StreamState {
  id: number;
  host: string;
  port: number;
  phase: 'opening' | 'open' | 'closed';
  socket: net.Socket | null;
  writeQueue: Buffer[];
  queuedBytes: number;
  startedAt: number;
}

const streams = new Map<number, StreamState>();
let connectionClosed = false;
let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let isAlive = true;
let queuedBytes = 0; // 这条连接上所有流共享的 client→target 待写队列
```

- `heartbeatTimer` / `isAlive` / `ws.on('pong')` 仍然是**连接级**的（保留原逻辑，不随某条流结束而清除）。
- `tunnels.add(ws)` / `tunnels.delete(ws)` 仍然是连接级；`RELAY_MAX_CONNS` 仍只数连接。
- `connId`、`openedAt`、`log()` 保留；日志统一加 `stream: id` 字段（`host`/`port` 也来自对应流）。

## 2. 帧编解码（新增一个小模块，可复制 Workers 的实现）

Workers 的 [src/worker/frames.ts](../src/worker/frames.ts) 是参考实现（仅 4 个函数/常量，不依赖 Cloudflare API，可直接在 Node 用）：

```ts
export const STREAM_HEADER_BYTES = 4;
export const MAX_STREAM_ID = 0xffffffff;
export function isValidStreamId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_STREAM_ID;
}
export function encodeDataFrame(streamId: number, payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(streamId, 0);
  payload.copy(frame, 4);
  return frame;
}
export function decodeDataFrame(frame: Buffer): { streamId: number; payload: Buffer } | null {
  if (frame.length < 4) return null;
  const streamId = frame.readUInt32BE(0);
  return { streamId, payload: frame.subarray(4) };
}
```

- 不要复用旧的「raw Buffer 就是 payload」的解析方式；现在每个二进制消息前 4 字节一定是 streamId。
- `ws` 的 message 回调是 `(data: RawData, isBinary: boolean)`；沿用 `rawDataToBuffer(data)`。
- 出站：`ws.send(encodeDataFrame(stream.id, slice), { binary: true })`。入站 binary 必须 `isBinary === true`。
- 每条出站数据按 `limits.maxPayloadBytes`（32 KiB）切 payload（注意只在 payload 上切，不含 4 字节头），不要整条 chunk 发送。
- 入站整帧大小：binary 的 `frame.length - 4 > limits.maxPayloadBytes` 或 text 的 UTF-8 长度 > `limits.maxPayloadBytes` → `ws.close(1009, 'Message too big')`，不发送 error 帧。

## 3. 连接级与流级错误必须分开

这是一次语义变化，最容易漏：**旧代码里所有 `fail()` 都关闭整个 WS；新协议中绝大多数错误只结束那条流。**

新增两个函数：

```ts
function failStream(stream: StreamState, code: string, message: string): void {
  if (stream.phase === 'closed') return;
  stream.phase = 'closed';
  streams.delete(stream.id);
  try { stream.socket?.destroy(); } catch {}
  stream.socket = null;
  log('warn', 'stream_error', { stream: stream.id, host: stream.host, port: stream.port, code, message });
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'error', id: stream.id, code, message }));
  }
}

function closeConnectionWithError(code: string, message: string, closeCode: number): void {
  if (connectionClosed) return;
  connectionClosed = true;
  clearTimers();
  for (const stream of streams.values()) { stream.phase = 'closed'; stream.socket?.destroy(); }
  streams.clear();
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'error', code, message })); // 无 id = 连接级
      ws.close(closeCode, code);
    } else ws.terminate();
  } catch { ws.terminate(); }
  const force = setTimeout(() => ws.terminate(), 2000); force.unref?.();
}
```

- 流级 `error` 必须带 `id`；连接级 error 不带 `id`。
- 旧 `sendErrorAndClose` / `fail` 的所有调用点逐个判断：涉及某条流的 host、port、DNS、私网、connect、target、背压的，换成 `failStream`；只有 JSON/type/id 的协议错误、HANDSHAKE_TIMEOUT、连接级内部错误保留 `closeConnectionWithError`。
- `closeGracefully(1000, 'target ended')` 不再关连接：目标 EOF 时发 `{type:'fin',id}`、销毁该 socket、从 `streams` 删除；连接留着。
- 客户端发 `{"type":"fin","id":N}`：destroys N 的 socket、delete map；不额外回 fin。
- 正常 `ws.on('close', cleanup)`：清所有 streams + 清两个 timer + `tunnels.delete(ws)` + log `tunnel_closed`。

## 4. 消息处理改为流分发

### 4.1 文本消息（控制帧）

在 `ws.on('message', ...)` 中按 `isBinary` 分派，**不要再用 `phase` 决定消息是否合法**：

1. `isBinary === true`：`decodeDataFrame(buffer)`；`null` → 连接级 `INVALID_MESSAGE` 1002。
2. 找到 `streams.get(streamId)`：
   - 不存在：**直接忽略**（未知 / 已结束的迟到帧不能作为连接级错误）；
   - `phase === 'opening'`：`failStream(stream, 'NOT_CONNECTED', ...)`（旧协议里叫 `connected` 之前，新协议是 `opened` 之前）；
   - `phase === 'open'`：写目标。
3. `isBinary === false`：`JSON.parse(data.toString('utf8'))`，失败 → 连接级 `INVALID_JSON` 1002，非对象/未知 type → `INVALID_MESSAGE` 1002。
4. `type === 'open'`: 校验 `isValidStreamId`（失败为连接级 `INVALID_MESSAGE`）→ `streams.has(id)` → 回 `error(id, STREAM_EXISTS)` → `streams.size >= limits.maxStreamsPerConnection` → 回 `error(id, STREAM_LIMIT)` → 用 `canonicalizeHost` / `isHostAllowed` 校验 host → 用 `config.allowedPorts` 校验 port（失败均为 `error(id, HOST_NOT_ALLOWED / PORT_NOT_ALLOWED)`，**不关连接**）→ 创建 stream → 第一条通过校验的 open 到达时 `clearTimeout(handshakeTimer)` → `void openStream(stream)`。
5. `type === 'fin'`: 校验 id → 存在该流则结束；不存在则忽略。
6. 其他 type（包括旧的 `connect`）→ 连接级 `INVALID_MESSAGE` 1002。

### 4.2 `openStream(stream)` / `attachTarget(stream, socket)`

把旧 `openTarget()` 整体改成参数化的每流函数：

- 旧里的 `host` → `stream.host`，`port` → `stream.port`，`phase !== 'connecting'` → `stream.phase !== 'opening'`，`phase = 'open'` → `stream.phase = 'open'`；
- 旧里的 `fail(...)` → `failStream(stream, ...)`；
- 成功连到 socket 时：`stream.socket = socket; stream.phase = 'open'; attachTarget(stream, socket); ws.send(JSON.stringify({ type:'opened', id: stream.id })); add log connect_ok`（**先连上并挂好 target 再回 `opened`**，发送顺序和 Workers 一致）；
- 迟到 socket：如果 `stream.phase !== 'opening'`，`socket.destroy()`；
- `attachTarget` 里的 `socket.on('data')`：按 32 KiB 切 payload → `encodeDataFrame` → `ws.send`；
- `socket.on('end' | 'close')`：发送一次 `{type:'fin',id}` 并 `failStream` 风格释放（不要 `ws.close`）；避免 end 和 close 两个事件重复发送，用 `phase === 'closed'` 挡。
- `socket.on('error')`：`failStream(stream, 'TARGET_ERROR', ...)`。

### 4.3 背压：不要用连接级 `ws.pause()`

旧 Node 版用 `ws.pause()/resume()` 和 `socket.write()` 返回值做背压；多条流后 `ws.pause()` 会把**全部流**的入站都停掉，不能用。

参考做法：

- 每条流维护自己的 `writeQueue: Buffer[]`，只有该流 `socket.write()` 返回 false 或已有未清空队列时继续入队。
- `socket.once('drain', flush)` 后把该流队首顺序写出；不要对另一条流做任何事。
- 入队时累计 `stream.queuedBytes` 与连接级 `queuedBytes`；连接级超过 `limits.wsHighWaterBytes`（1 MiB）→ 对这条流 `failStream(stream, 'BACKPRESSURE', 'Too much client data queued for target')`（连接保留，其他流继续）。
- 出站（target→client）仍有连接级 `ws.bufferedAmount`：旧代码的 `socket.pause()` 针对单个 socket 可以保留；`ws.send` callback 里在 `bufferedAmount <= wsLowWaterBytes` 时只 resume 对应流，别使用 `ws.pause()`。
- 流从 map 移除后，它的 socket 必须 `destroy()`，队列引用会被 GC。

## 5. 握手超时与心跳

- 保留连接级 `handshakeTimer`：`setTimeout(..., limits.handshakeTimeoutMs)` 启动时判断 `!connectionClosed && streams.size === 0` 才 `HANDSHAKE_TIMEOUT`（close 1008）；
- **只有在第一条通过 host/port 校验并开始建连的 `open` 之后**才清 `handshakeTimer`（不要在第一帧非法 open 时清；清早了坏客户端会无限挂起）；
- 已有流后续结束，连接继续等待新 `open`，不再有超时；
- `heartbeatTimer` / `ws.ping()` / `ws.on('pong')` 保留原样，它是整个连接的存活检查。
- Workers 版没有 ping；两边协议帧完全相同，不因心跳实现差异改变帧格式。

## 6. 测试改造（`test/tunnel-hub.spec.ts`）

现有 16 项测试全部按旧 `connect → connected` 写，需要同步改：

- 测试 helper：把 `connectExpectError` 改为发送 `{type:'open',id,host,port}`，断言 `{type:'error',id,code}`（**不要**断言 WS 被关闭）；
- 新增：同连接 2 条流并行、数据不串流、一个 `error`/`fin` 不影响另一条；
- 新增：`id` 重复 `STREAM_EXISTS`、超 `maxStreamsPerConnection` `STREAM_LIMIT`、数据早于 `opened` → `NOT_CONNECTED`、未知 id 忽略；
- 新增：`open` 一处 host / port / private DNS 错误后连接不关，还能继续 `open` 新流；
- 改：`target.end()` 现在得到 `fin(id)` 且 WS 不关闭；`TARGET_ERROR` 只结束目标流；
- 改：消息超过 `maxPayloadBytes` 仍 close 1009；旧 `UNEXPECTED_TEXT` 不再存在（文本控制帧是正常的）；
- 改：`CONNECT_TIMEOUT`/`CONNECT_FAILED`/`DNS_FAILED`/`PRIVATE_ADDRESS` 断言带 id 且连接不关；
- 改：背压 `BACKPRESSURE` 断言带 id、流被销毁、连接不一定关；
- 新增：`handshakeTimeoutMs` 只负责第一条合法 `open`；收到后清 timer。
- 不要动 `src/worker/` 的测试（已按新协议通过）；`test/worker-*.spec.ts` 是 Workers 实现的参考验收。

## 7. 验收步骤

1. `npm run typecheck`（`tsconfig.json` + `tsconfig.worker.json`）通过；`npm test` 全过。
2. 本地起 NestJS（`RELAY_COLAMS=... PORT=8000 npm run start:prod`），用一个使用新协议的 `ws` 客户端：
   - 连 `ws://127.0.0.1:8000/tunnel`（带 `X-Relay-Colams`）；
   - 先发 `{"type":"open","id":1,"host":"example.com","port":80}` → 等 `{"type":"opened","id":1}`；
   - 发 `[0,0,0,1] + payload` → 收到 `opened` 之后的二进制回包；
   - 再发 `{"type":"open","id":2,...}`，两条同时收发；
   - 发 `{"type":"fin","id":1}` 后第二条还能收发；
   - `open` 非法 host → 有 id 的 `error` 而非关闭. 
3. 与新客户端+Workers 版对比同一组字节序列：帧格式完全一致。
4. Koyeb 上部署后确认 `/healthz` 200；保留原 `RELAY_COLAMS` / `RELAY_TOKEN` / 白名单设置。

## 8. 回退

- 协议切换是 breaking change，代码回退必须与客户端回退同步。
- 没有旧格式兼容分支是刻意选择，不要为了灰度再加回两套状态机。
- 回退方式：回滚 `src/server/tunnel-hub.ts` 到改造前 commit（客户端也一起回滚）。
