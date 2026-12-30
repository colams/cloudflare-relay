import { isIP } from 'node:net';

import { LIMITS } from '../shared/config.js';
import type { RelayConfig, RelayLimits } from '../shared/config.js';
import { canonicalizeHost, isHostAllowed } from '../shared/host-policy.js';
import { isPublicAddress } from '../shared/ip.js';
import type { AppLogger, LogFields, LogLevel } from '../shared/logger.js';
import {
  STREAM_HEADER_BYTES,
  decodeDataFrame,
  encodeDataFrame,
  isValidStreamId,
} from './frames.js';

export interface LookupRecord {
  address: string;
  family?: number;
}

export type LookupFn = (
  host: string,
  options: { all: true; verbatim: true },
) => Promise<LookupRecord[]>;

/** cloudflare:sockets.Socket 中本实现实际使用的部分。 */
export interface RelaySocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  close(): Promise<void>;
}

export type ConnectTcpFn = (
  address: string,
  port: number,
  timeoutMs: number,
) => Promise<RelaySocket>;

/** Workers WebSocket 中本状态机实际使用的部分；测试里可以用假对象实现。 */
export interface RelayWebSocket {
  readonly readyState: number;
  binaryType: string;
  accept(): void;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

export interface TunnelOptions {
  config: RelayConfig;
  limits?: Partial<RelayLimits>;
  logger: AppLogger;
  lookup: LookupFn;
  connectTcp: ConnectTcpFn;
  connectionId?: string;
}

const textEncoder = new TextEncoder();

/** 与 protocol.json 对齐的错误码清单；新增/删除错误码时必须同步契约与测试。 */
export const STREAM_ERROR_CODES = [
  'HOST_NOT_ALLOWED',
  'PORT_NOT_ALLOWED',
  'DNS_FAILED',
  'PRIVATE_ADDRESS',
  'CONNECT_TIMEOUT',
  'CONNECT_FAILED',
  'NOT_CONNECTED',
  'TARGET_ERROR',
  'BACKPRESSURE',
  'STREAM_EXISTS',
  'STREAM_LIMIT',
  'INTERNAL_ERROR',
] as const;
export type StreamErrorCode = (typeof STREAM_ERROR_CODES)[number];

export const CONNECTION_ERROR_CODES = [
  'INVALID_JSON',
  'INVALID_MESSAGE',
  'HANDSHAKE_TIMEOUT',
  'INTERNAL_ERROR',
] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

type CodedError = Error & { code?: string };

function timeoutError(): CodedError {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

function errorCode(err: unknown): string {
  return (err as CodedError | undefined)?.code ?? 'UNKNOWN';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), Math.max(1, ms));
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function closeSocketQuietly(socket: RelaySocket | null): void {
  if (!socket) return;
  try {
    void socket.close().catch(() => {});
  } catch {}
}

/** 除了 connectTcp 自己的预算，状态机再强制一个外层超时；迟到成功的 socket 会立即关闭。 */
function connectWithTimeout(
  connectTcp: ConnectTcpFn,
  address: string,
  port: number,
  ms: number,
): Promise<RelaySocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError());
    }, Math.max(1, ms));

    let pending: Promise<RelaySocket>;
    try {
      pending = connectTcp(address, port, ms);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    Promise.resolve(pending).then(
      (socket) => {
        if (settled) {
          closeSocketQuietly(socket);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function randomConnectionId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface StreamState {
  id: number;
  host: string;
  port: number;
  state: 'opening' | 'open' | 'closed';
  socket: RelaySocket | null;
  writer: WritableStreamDefaultWriter<Uint8Array> | null;
  writeChain: Promise<void>;
  queuedBytes: number;
  startedAt: number;
}

/**
 * 接管一条已经 accept 的 Worker WebSocket，运行统一多路复用隧道协议：
 * - 文本控制帧：open / fin（client → server），opened / fin / error（server → client）；
 * - 二进制数据帧：4 字节大端 streamId + payload，可同时承载多条目标 TCP 流。
 * 一条连接内的多条流互不干扰；连接关闭才会终止全部流。
 */
export function startTunnel(ws: RelayWebSocket, options: TunnelOptions): void {
  const { config, logger, lookup, connectTcp } = options;
  const limits: RelayLimits = { ...LIMITS, ...(options.limits ?? {}) };
  const connId = options.connectionId ?? randomConnectionId();
  const openedAt = Date.now();

  const streams = new Map<number, StreamState>();
  let connectionClosed = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let queuedBytes = 0;

  function connLog(
    level: Exclude<LogLevel, 'silent'>,
    event: string,
    extra: LogFields = {},
  ): void {
    logger[level](event, { conn: connId, ...extra });
  }

  function streamLog(
    stream: StreamState,
    level: Exclude<LogLevel, 'silent'>,
    event: string,
    extra: LogFields = {},
  ): void {
    logger[level](event, {
      conn: connId,
      stream: stream.id,
      host: stream.host,
      port: stream.port,
      ...extra,
    });
  }

  function clearHandshakeTimer(): void {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  }

  function sendJson(payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }

  function releaseStream(stream: StreamState): void {
    if (stream.state === 'closed') return;
    stream.state = 'closed';
    streams.delete(stream.id);
    const socket = stream.socket;
    stream.socket = null;
    stream.writer = null;
    closeSocketQuietly(socket);
  }

  function streamError(stream: StreamState, code: StreamErrorCode, message: string): void {
    if (stream.state === 'closed') return;
    streamLog(stream, 'warn', 'stream_error', { code, message });
    releaseStream(stream);
    sendJson({ type: 'error', id: stream.id, code, message });
  }

  function finishStream(stream: StreamState): void {
    if (stream.state === 'closed') return;
    streamLog(stream, 'info', 'stream_finished');
    releaseStream(stream);
    sendJson({ type: 'fin', id: stream.id });
  }

  function closeConnection(code: number, reason: string): void {
    if (connectionClosed) return;
    connectionClosed = true;
    clearHandshakeTimer();
    for (const stream of [...streams.values()]) releaseStream(stream);
    try {
      ws.close(code, reason);
    } catch {
      try { ws.close(); } catch {}
    }
    connLog('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
  }

  function connectionError(code: ConnectionErrorCode, message: string, closeCode: number): void {
    if (connectionClosed) return;
    connLog('warn', 'connection_error', { code, message });
    sendJson({ type: 'error', code, message });
    closeConnection(closeCode, code);
  }

  function cleanup(): void {
    if (connectionClosed) return;
    connectionClosed = true;
    clearHandshakeTimer();
    for (const stream of [...streams.values()]) releaseStream(stream);
    connLog('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
  }

  function writeToTarget(stream: StreamState, bytes: Uint8Array): void {
    if (stream.state !== 'open' || !stream.writer) return;
    if (bytes.byteLength === 0) return;
    if (queuedBytes + bytes.byteLength > limits.wsHighWaterBytes) {
      streamLog(stream, 'warn', 'client_backpressure_limit', {
        queuedBytes,
        incomingBytes: bytes.byteLength,
        maxQueuedBytes: limits.wsHighWaterBytes,
      });
      // 只终止这一条流，同一 WS 上的其他流不受影响。
      streamError(stream, 'BACKPRESSURE', 'Too much client data queued for target');
      return;
    }

    queuedBytes += bytes.byteLength;
    stream.queuedBytes += bytes.byteLength;
    const targetWriter = stream.writer;
    stream.writeChain = stream.writeChain.then(async () => {
      try {
        if (stream.state === 'open') await targetWriter.write(bytes);
      } catch (err) {
        if (stream.state === 'open') {
          streamLog(stream, 'warn', 'target_write_failed', {
            code: errorCode(err),
            message: errorMessage(err),
          });
          streamError(stream, 'TARGET_ERROR', 'Target connection error');
        }
      } finally {
        queuedBytes -= bytes.byteLength;
        stream.queuedBytes -= bytes.byteLength;
      }
    });
  }

  async function pumpTarget(stream: StreamState, socket: RelaySocket): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = socket.readable.getReader();
      while (stream.state === 'open') {
        const { done, value } = await reader.read();
        if (stream.state !== 'open') break;
        if (done) {
          finishStream(stream);
          break;
        }
        if (!value || value.byteLength === 0) continue;
        for (let offset = 0; offset < value.byteLength && stream.state === 'open'; offset += limits.maxPayloadBytes) {
          const slice = value.slice(offset, Math.min(value.byteLength, offset + limits.maxPayloadBytes));
          try {
            ws.send(encodeDataFrame(stream.id, slice));
          } catch (err) {
            connLog('warn', 'ws_send_failed', { code: errorCode(err), message: errorMessage(err) });
            connectionError('INTERNAL_ERROR', 'Internal relay error', 1011);
            break;
          }
        }
      }
    } catch (err) {
      if (stream.state === 'open') {
        streamLog(stream, 'warn', 'target_read_failed', {
          code: errorCode(err),
          message: errorMessage(err),
        });
        streamError(stream, 'TARGET_ERROR', 'Target connection error');
      }
    } finally {
      if (reader) {
        try { reader.releaseLock(); } catch {}
      }
    }
  }

  async function openStream(stream: StreamState): Promise<void> {
    const deadline = Date.now() + limits.connectTimeoutMs;
    const dnsStartedAt = Date.now();
    let records: LookupRecord[];
    try {
      records = await withTimeout(
        lookup(stream.host, { all: true, verbatim: true }),
        deadline - Date.now(),
      );
    } catch (err) {
      streamLog(stream, 'warn', 'dns_lookup_failed', {
        durationMs: Date.now() - dnsStartedAt,
        code: errorCode(err),
        message: errorMessage(err),
      });
      if (stream.state === 'opening') streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
      return;
    }
    const dnsMs = Date.now() - dnsStartedAt;
    if (stream.state !== 'opening') return;

    if (!Array.isArray(records) || records.length === 0) {
      streamLog(stream, 'warn', 'dns_lookup_empty', { durationMs: dnsMs });
      streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
      return;
    }

    const resolved = records.map((record) => ({
      address: typeof record?.address === 'string' ? record.address : null,
      family: record?.family ?? null,
    }));
    streamLog(stream, 'debug', 'dns_lookup_ok', { durationMs: dnsMs, addressCount: records.length, addresses: resolved });

    const addresses: string[] = [];
    for (const record of records) {
      const address = record && record.address;
      if (typeof address !== 'string' || !isPublicAddress(address)) {
        streamLog(stream, 'warn', 'private_address_rejected', {
          durationMs: dnsMs,
          addressCount: records.length,
          addresses: resolved,
          blocked: resolved.filter((r) => r.address === null || !isPublicAddress(r.address)),
        });
        streamError(stream, 'PRIVATE_ADDRESS', 'Target resolves to a non-public address');
        return;
      }
      if (!addresses.includes(address)) addresses.push(address);
    }
    if (addresses.length === 0) {
      streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
      return;
    }

    // Happy Eyeballs 地址排序：IPv4 / IPv6 交替排列（IPv4 先），保证截断到上限时两族地址都有代表，
    // 后续 IPv4 与 IPv6 各走一条并行拨号通道。
    const v4Addresses = addresses.filter((address) => isIP(address) === 4);
    const v6Addresses = addresses.filter((address) => isIP(address) === 6);
    const interleaved: string[] = [];
    for (let i = 0; i < Math.max(v4Addresses.length, v6Addresses.length); i += 1) {
      if (i < v4Addresses.length) interleaved.push(v4Addresses[i]);
      if (i < v6Addresses.length) interleaved.push(v6Addresses[i]);
    }
    addresses.length = 0;
    addresses.push(...interleaved);
    // CDN 常同时返回大量 A + AAAA（例如 9 个 IPv4 + 9 个 IPv6 = 18 条）。
    // 此时上面已经校验全部解析结果都是公网地址，不应因为记录多就判 DNS 失败：
    // 交替保留两族地址并截断到上限，只限制实际连接尝试次数。
    if (addresses.length > limits.maxAddressesPerHost) {
      streamLog(stream, 'warn', 'dns_too_many_addresses', {
        durationMs: dnsMs,
        addressCount: records.length,
        uniqueAddressCount: addresses.length,
        maxAddressesPerHost: limits.maxAddressesPerHost,
        addresses: resolved,
        selected: addresses.slice(0, limits.maxAddressesPerHost),
      });
      addresses.length = limits.maxAddressesPerHost;
    }

    let lastError: CodedError | null = null;
    let attemptCount = 0;
    let winnerAddress: string | null = null;
    // 每条通道的第一个地址给足时间（总预算的 60%），同族后续地址平分剩余。
    const firstAttemptBudget = Math.max(1, Math.floor(limits.connectTimeoutMs * 0.6));

    // Happy Eyeballs：IPv4 与 IPv6 各一条拨号通道并行竞速，任一通道先连上即使用。
    // 双栈 CDN 域名常出现某一族地址从机房整体不可达：串行拨号可能要等前面 9 个 IPv4
    // 全部超时后才轮到 IPv6（实测 ~14s），容易拖过客户端超时表现为“无法访问”。
    // 每条通道内部仍按 DNS 顺序尝试本族地址。
    const lanes: string[][] = [
      addresses.filter((address) => isIP(address) === 4),
      addresses.filter((address) => isIP(address) === 6),
    ].filter((lane) => lane.length > 0);

    let raceFinished = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveRace: ((socket: RelaySocket | null) => void) | null = null;
    const race = new Promise<RelaySocket | null>((resolve) => { resolveRace = resolve; });
    const finishRace = (socket: RelaySocket | null): void => {
      if (raceFinished) {
        closeSocketQuietly(socket);
        return;
      }
      raceFinished = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      resolveRace?.(socket);
    };
    deadlineTimer = setTimeout(() => finishRace(null), Math.max(1, deadline - Date.now()));

    const dialLane = async (lane: string[]): Promise<void> => {
      for (let i = 0; i < lane.length; i += 1) {
        if (raceFinished || stream.state !== 'opening') return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const attemptTimeout = i === 0
          ? Math.min(firstAttemptBudget, remaining)
          : Math.max(1, Math.floor(remaining / (lane.length - i)));
        const address = lane[i];
        attemptCount += 1;
        const attemptStartedAt = Date.now();

        let socket: RelaySocket;
        try {
          socket = await connectWithTimeout(connectTcp, address, stream.port, attemptTimeout);
        } catch (err) {
          lastError = err as CodedError;
          streamLog(stream, 'debug', 'connect_attempt_failed', {
            address,
            attempt: attemptCount,
            attemptCount: lane.length,
            timeoutMs: attemptTimeout,
            durationMs: Date.now() - attemptStartedAt,
            code: errorCode(err),
            message: errorMessage(err),
          });
          continue;
        }

        if (raceFinished || stream.state !== 'opening') {
          closeSocketQuietly(socket);
          return;
        }
        winnerAddress = address;
        finishRace(socket);
        return;
      }
    };

    let lanesLeft = lanes.length;
    const laneTasks = lanes.map((lane) => dialLane(lane).finally(() => {
      lanesLeft -= 1;
      if (lanesLeft === 0) finishRace(null);
    }));
    void Promise.all(laneTasks).catch(() => {});

    const socket = await race;
    if (socket === null) {
      if (stream.state !== 'opening') return;
      // lastError 在拨号闭包里赋值，这里显式断言类型，避免 TS 把闭包外的变量收窄为初始值 null。
      const failure = lastError as CodedError | null;
      streamLog(stream, 'warn', 'connect_attempts_exhausted', {
        attemptCount,
        addressCount: addresses.length,
        lastCode: failure?.code ?? null,
        lastMessage: failure ? failure.message : null,
        durationMs: Date.now() - stream.startedAt,
      });
      if ((failure && failure.code === 'ETIMEDOUT') || Date.now() >= deadline) {
        streamError(stream, 'CONNECT_TIMEOUT', 'Timed out connecting to target');
      } else {
        streamError(stream, 'CONNECT_FAILED', 'Could not connect to target');
      }
      return;
    }
    if (stream.state !== 'opening') {
      closeSocketQuietly(socket);
      return;
    }

    stream.socket = socket;
    stream.state = 'open';
    try {
      stream.writer = socket.writable.getWriter();
    } catch (err) {
      streamLog(stream, 'warn', 'target_writer_failed', { code: errorCode(err), message: errorMessage(err) });
      streamError(stream, 'TARGET_ERROR', 'Target connection error');
      return;
    }
    void pumpTarget(stream, socket);

    try {
      ws.send(JSON.stringify({ type: 'opened', id: stream.id }));
    } catch (err) {
      connLog('warn', 'ws_send_opened_failed', { code: errorCode(err), message: errorMessage(err) });
      connectionError('INTERNAL_ERROR', 'Internal relay error', 1011);
      return;
    }

    streamLog(stream, 'info', 'connect_ok', {
      durationMs: Date.now() - stream.startedAt,
      address: winnerAddress,
      attempt: attemptCount,
      attemptCount: addresses.length,
    });
  }

  function handleOpen(message: Record<string, unknown>): void {
    const id = message.id;
    if (!isValidStreamId(id)) {
      connectionError('INVALID_MESSAGE', 'open.id must be an integer from 1 to 4294967295', 1002);
      return;
    }
    if (streams.has(id)) {
      sendJson({ type: 'error', id, code: 'STREAM_EXISTS', message: 'Stream id is already in use' });
      return;
    }
    if (streams.size >= limits.maxStreamsPerConnection) {
      sendJson({
        type: 'error',
        id,
        code: 'STREAM_LIMIT',
        message: 'Too many active streams on this connection',
      });
      return;
    }

    const normalizedHost = typeof message.host === 'string' ? canonicalizeHost(message.host) : null;
    if (!normalizedHost || !isHostAllowed(normalizedHost, config.allowedHosts)) {
      const msg = config.allowedHosts === null
        ? 'Host must be a valid DNS name; IP literals are not allowed'
        : 'Host is not allowed by RELAY_ALLOWED_HOSTS';
      connLog('warn', 'stream_open_rejected', { stream: id, code: 'HOST_NOT_ALLOWED', message: msg });
      sendJson({ type: 'error', id, code: 'HOST_NOT_ALLOWED', message: msg });
      return;
    }
    const portValue = message.port;
    if (typeof portValue !== 'number' || !Number.isInteger(portValue) || !config.allowedPorts.has(portValue)) {
      connLog('warn', 'stream_open_rejected', {
        stream: id,
        host: normalizedHost,
        port: portValue,
        code: 'PORT_NOT_ALLOWED',
        message: 'Port is not allowed by RELAY_ALLOWED_PORTS',
      });
      sendJson({
        type: 'error',
        id,
        code: 'PORT_NOT_ALLOWED',
        message: 'Port is not allowed by RELAY_ALLOWED_PORTS',
      });
      return;
    }

    const stream: StreamState = {
      id,
      host: normalizedHost,
      port: portValue,
      state: 'opening',
      socket: null,
      writer: null,
      writeChain: Promise.resolve(),
      queuedBytes: 0,
      startedAt: Date.now(),
    };
    // 第一条通过校验并真正开始建连的 open 之后，10s 握手超时即停止；
    // 连接可在无流时继续等待新的 open。
    clearHandshakeTimer();
    streams.set(id, stream);
    streamLog(stream, 'info', 'connect_request');
    void openStream(stream).catch((err) => {
      logger.error('connect_internal_error', {
        conn: connId,
        stream: id,
        host: normalizedHost,
        port: portValue,
        code: errorCode(err),
      });
      streamError(stream, 'INTERNAL_ERROR', 'Internal relay error');
    });
  }

  function handleFin(message: Record<string, unknown>): void {
    const id = message.id;
    if (!isValidStreamId(id)) {
      connectionError('INVALID_MESSAGE', 'fin.id must be an integer from 1 to 4294967295', 1002);
      return;
    }
    const stream = streams.get(id);
    if (!stream) return;
    streamLog(stream, 'info', 'stream_closed_by_client');
    releaseStream(stream);
  }

  function handleText(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      connectionError('INVALID_JSON', 'Control message must be valid JSON', 1002);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      connectionError('INVALID_MESSAGE', 'Control message must be a JSON object', 1002);
      return;
    }
    const record = message as Record<string, unknown>;
    if (record.type === 'open') {
      handleOpen(record);
      return;
    }
    if (record.type === 'fin') {
      handleFin(record);
      return;
    }
    connectionError('INVALID_MESSAGE', 'Unknown control message type', 1002);
  }

  function handleBinary(bytes: Uint8Array): void {
    let decoded;
    try {
      decoded = decodeDataFrame(bytes);
    } catch {
      connectionError('INVALID_MESSAGE', 'Binary data frame has an invalid stream id', 1002);
      return;
    }
    if (!decoded) {
      connectionError('INVALID_MESSAGE', 'Binary data frame must start with a 4-byte stream id', 1002);
      return;
    }
    const stream = streams.get(decoded.streamId);
    // 已结束 / 未知的 streamId：忽略在途的迟到帧，不升级为连接级错误。
    if (!stream) return;
    if (stream.state === 'opening') {
      streamError(stream, 'NOT_CONNECTED', 'No data is allowed before opened');
      return;
    }
    if (stream.state !== 'open') return;
    writeToTarget(stream, decoded.payload);
  }

  function handleMessage(data: unknown): void {
    if (connectionClosed) return;
    const isText = typeof data === 'string';
    let bytes: Uint8Array | null = null;
    if (isText) {
      bytes = textEncoder.encode(data as string);
    } else {
      bytes = toBytes(data);
    }
    if (!bytes) {
      connectionError('INVALID_MESSAGE', 'Unsupported WebSocket message type', 1002);
      return;
    }
    const messageLimit = limits.maxPayloadBytes + (isText ? 0 : STREAM_HEADER_BYTES);
    if (bytes.byteLength > messageLimit) {
      connLog('warn', 'message_too_large', {
        bytes: bytes.byteLength,
        maxPayloadBytes: limits.maxPayloadBytes,
      });
      closeConnection(1009, 'Message too big');
      return;
    }
    if (isText) {
      handleText(data as string);
      return;
    }
    handleBinary(bytes);
  }

  ws.addEventListener('message', (event) => {
    handleMessage(event?.data);
  });
  ws.addEventListener('close', () => cleanup());
  ws.addEventListener('error', (event) => {
    const e = event as { error?: { name?: string }; message?: string } | undefined;
    connLog('warn', 'ws_error', { code: e?.error?.name ?? e?.message ?? 'ERROR' });
  });

  connLog('info', 'tunnel_opened');
  handshakeTimer = setTimeout(() => {
    if (!connectionClosed && streams.size === 0) {
      connectionError('HANDSHAKE_TIMEOUT', 'No open message received', 1008);
    }
  }, Math.max(1, limits.handshakeTimeoutMs));
}
