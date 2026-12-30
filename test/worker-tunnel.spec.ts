import { afterEach, describe, expect, test } from 'vitest';
import { isIP } from 'node:net';

import { LIMITS } from '../src/shared/config.js';
import type { RelayConfig, RelayLimits } from '../src/shared/config.js';
import type { AppLogger } from '../src/shared/logger.js';
import { decodeDataFrame, encodeDataFrame } from '../src/worker/frames.js';
import { startTunnel } from '../src/worker/tunnel.js';
import type { ConnectTcpFn, LookupFn, LookupRecord } from '../src/worker/tunnel.js';
import { FakeRelaySocket, FakeWebSocket, captureLogger, settle, silentLogger, waitFor } from './worker-fakes.js';

const PUBLIC_V4 = '93.184.216.34';
const active: FakeWebSocket[] = [];

afterEach(async () => {
  for (const ws of active.splice(0)) ws.emitClose();
  await settle();
});

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: 0,
    token: 'unit-test-token',
    colams: 'unit-test-colams',
    allowedHosts: ['qq.com'],
    allowedPorts: new Set([443, 80]),
    maxConns: 20,
    logLevel: 'silent',
    docsEnabled: true,
    debugEnabled: false,
    ...overrides,
  };
}

interface NewTestOptions {
  config?: Partial<RelayConfig>;
  limits?: Partial<RelayLimits>;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
  logger?: AppLogger;
}

function newTest(options: NewTestOptions = {}) {
  const ws = new FakeWebSocket(0);
  ws.accept();
  active.push(ws);

  const lookups: string[] = [];
  const connects: Array<{ address: string; port: number; timeoutMs: number }> = [];
  const sockets: FakeRelaySocket[] = [];

  const lookup: LookupFn = async (host, lookupOptions) => {
    lookups.push(host);
    if (options.lookup) return options.lookup(host, lookupOptions);
    return [{ address: PUBLIC_V4, family: 4 }];
  };

  const connectTcp: ConnectTcpFn = async (address, port, timeoutMs) => {
    connects.push({ address, port, timeoutMs });
    if (options.connectTcp) return options.connectTcp(address, port, timeoutMs);
    const socket = new FakeRelaySocket();
    sockets.push(socket);
    return socket;
  };

  startTunnel(ws, {
    config: makeConfig(options.config),
    limits: { handshakeTimeoutMs: 500, connectTimeoutMs: 300, ...options.limits },
    logger: options.logger ?? silentLogger(),
    lookup,
    connectTcp,
  });

  return {
    ws,
    lookups,
    connects,
    sockets,
    get lastSocket(): FakeRelaySocket | null {
      return sockets.at(-1) ?? null;
    },
  };
}

function openMessage(id = 1, host = 'www.qq.com', port = 443) {
  return { type: 'open', id, host, port };
}

function dataFrame(id: number, bytes: number[] | Uint8Array = [1, 2, 3]): Uint8Array {
  return encodeDataFrame(id, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

async function openAndAwaitOpened(h: ReturnType<typeof newTest>, id = 1): Promise<FakeRelaySocket> {
  h.ws.emitMessage(JSON.stringify(openMessage(id)));
  await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'opened' && m.id === id));
  return h.sockets.at(-1)!;
}

async function awaitFrame(
  h: ReturnType<typeof newTest>,
  predicate: (message: any) => boolean,
): Promise<any> {
  await waitFor(() => h.ws.jsonMessages().some(predicate));
  return h.ws.jsonMessages().find(predicate);
}

describe('Worker tunnel 统一多路复用协议', () => {
  test('open → opened → 双向二进制数据按 streamId 转发', async () => {
    const h = newTest();
    const socket = await openAndAwaitOpened(h, 1);

    expect(h.lookups).toEqual(['www.qq.com']);
    expect(h.connects).toHaveLength(1);
    expect(h.connects[0].address).toBe(PUBLIC_V4);
    expect(h.connects[0].port).toBe(443);
    expect(socket).not.toBeNull();

    h.ws.emitMessage(dataFrame(1, [1, 2, 3]));
    await waitFor(() => socket.received.length === 1);
    expect(Array.from(socket.received[0])).toEqual([1, 2, 3]);

    socket.push(new Uint8Array([9, 8, 7]));
    await waitFor(() => h.ws.binaryMessages().length === 1);
    const decoded = decodeDataFrame(h.ws.binaryMessages()[0]);
    expect(decoded?.streamId).toBe(1);
    expect(Array.from(decoded!.payload)).toEqual([9, 8, 7]);

    h.ws.emitClose();
    await settle();
    expect(socket.closed).toBe(true);
  });

  test('同一连接上的多条流互相隔离：数据不串流，关一条不影响另一条', async () => {
    const h = newTest();
    const s1 = await openAndAwaitOpened(h, 1);
    const s2 = await openAndAwaitOpened(h, 2);

    h.ws.emitMessage(dataFrame(1, [10]));
    h.ws.emitMessage(dataFrame(2, [20]));
    await waitFor(() => s1.received.length === 1 && s2.received.length === 1);
    expect(Array.from(s1.received[0])).toEqual([10]);
    expect(Array.from(s2.received[0])).toEqual([20]);

    s1.push(new Uint8Array([11]));
    s2.push(new Uint8Array([22]));
    await waitFor(() => h.ws.binaryMessages().length === 2);
    expect(h.ws.binaryMessages().map((b) => {
      const d = decodeDataFrame(b)!;
      return [d.streamId, ...d.payload];
    })).toEqual(expect.arrayContaining([[1, 11], [2, 22]]));

    s1.end();
    await awaitFrame(h, (m) => m.type === 'fin' && m.id === 1);
    expect(h.ws.closeCalls).toHaveLength(0);

    // 流 2 不受流 1 结束影响。
    h.ws.emitMessage(dataFrame(2, [33]));
    await waitFor(() => s2.received.length === 2);
    expect(Array.from(s2.received[1])).toEqual([33]);

    // 已结束的 streamId 的迟到帧被忽略，不升级成连接级错误。
    h.ws.emitMessage(dataFrame(1, [44]));
    await settle();
    expect(h.ws.jsonMessages().some((m) => m.type === 'error')).toBe(false);
    expect(h.ws.closeCalls).toHaveLength(0);

    // 关闭后 id 可以重新使用。
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    await waitFor(() => h.ws.jsonMessages().filter((m) => m.type === 'opened' && m.id === 1).length === 2);
    const s1b = h.sockets.at(-1)!;
    expect(s1b).not.toBe(s1);
    h.ws.emitMessage(dataFrame(1, [55]));
    await waitFor(() => s1b.received.length === 1);
    expect(Array.from(s1b.received[0])).toEqual([55]);
  });

  test('白名单/端口/DNS 私网错误都是该 stream 的 error，连接可继续使用', async () => {
    let lookupCalls = 0;
    const h = newTest({
      lookup: async () => {
        lookupCalls += 1;
        return [{ address: PUBLIC_V4, family: 4 }];
      },
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });

    h.ws.emitMessage(JSON.stringify(openMessage(1, 'evilqq.com')));
    let err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('HOST_NOT_ALLOWED');
    expect(lookupCalls).toBe(0);

    h.ws.emitMessage(JSON.stringify(openMessage(2, 'www.qq.com', 22)));
    err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 2);
    expect(err.code).toBe('PORT_NOT_ALLOWED');
    expect(lookupCalls).toBe(0);

    const h3 = newTest({
      lookup: async () => [
        { address: PUBLIC_V4, family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });
    h3.ws.emitMessage(JSON.stringify(openMessage(3)));
    err = await awaitFrame(h3, (m) => m.type === 'error' && m.id === 3);
    expect(err.code).toBe('PRIVATE_ADDRESS');
    expect(h3.ws.closeCalls).toHaveLength(0);

    // 出错的只是那条流；同一条连接还能继续 open 别的流。
    h.ws.emitMessage(JSON.stringify(openMessage(4)));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error' && m.id === 4));
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('仅单条流失败不会关闭连接：白名单错误后还能成功 open 新流', async () => {
    const h = newTest();
    h.ws.emitMessage(JSON.stringify(openMessage(1, 'evilqq.com')));
    await awaitFrame(h, (m) => m.code === 'HOST_NOT_ALLOWED');

    const socket = await openAndAwaitOpened(h, 2);
    expect(socket).not.toBeNull();
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('PRIVATE_ADDRESS 的日志保留完整 DNS 结果、blocked 地址与 stream 上下文', async () => {
    const { logger, events } = captureLogger();
    const h = newTest({
      logger,
      lookup: async () => [
        { address: PUBLIC_V4, family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(7)));
    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 7);
    expect(err.code).toBe('PRIVATE_ADDRESS');
    const rejected = events.find((entry) => entry.event === 'private_address_rejected');
    expect(rejected?.addresses).toEqual([
      { address: PUBLIC_V4, family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    expect(rejected?.blocked).toEqual([{ address: '127.0.0.1', family: 4 }]);
    expect(rejected?.host).toBe('www.qq.com');
    expect(rejected?.port).toBe(443);
    expect(rejected?.stream).toBe(7);
  });

  test('DNS 结果超过上限时按 IPv4/IPv6 交替保留并截断，不返回 DNS_FAILED', async () => {
    const records: LookupRecord[] = [
      ...Array.from({ length: 9 }, (_, i) => ({ address: '93.184.216.' + (i + 1), family: 4 })),
      ...Array.from({ length: 9 }, (_, i) => ({
        address: '2606:2800:220:1:248:1893:25c8:' + (i + 1).toString(16).padStart(4, '0'),
        family: 6,
      })),
    ];
    const h = newTest({
      lookup: async () => records,
      connectTcp: async () => {
        throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));

    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('CONNECT_FAILED');
    expect(h.connects).toHaveLength(LIMITS.maxAddressesPerHost);
    const called = h.connects.map((c) => c.address);
    expect(new Set(called).size).toBe(LIMITS.maxAddressesPerHost);
    expect(called.filter((address) => isIP(address) === 4)).toEqual(
      records.slice(0, 8).map((r) => r.address),
    );
    expect(called.filter((address) => isIP(address) === 6)).toEqual(
      records.slice(9, 17).map((r) => r.address),
    );
  });

  test('Happy Eyeballs：IPv6 通道先连上时不等待 IPv4 通道超时', async () => {
    const records: LookupRecord[] = [
      { address: '93.184.216.10', family: 4 },
      { address: '93.184.216.11', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:0001', family: 6 },
      { address: '2606:2800:220:1:248:1893:25c8:0002', family: 6 },
    ];
    const v6Socket = new FakeRelaySocket();
    const v6Ready = new Promise<FakeRelaySocket>((resolve) => {
      setTimeout(() => resolve(v6Socket), 20);
    });
    const h = newTest({
      lookup: async () => records,
      // IPv4 通道始终挂起，模拟从机房到 IPv4 地址黑洞（既不成功也不立即拒绝）。
      connectTcp: (address) => (isIP(address) === 6 ? v6Ready : new Promise<never>(() => {})),
      limits: { connectTimeoutMs: 2000, handshakeTimeoutMs: 1000 },
    });
    const started = Date.now();
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    await awaitFrame(h, (m) => m.type === 'opened' && m.id === 1);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(600);
    expect(h.connects.some((c) => c.address === records[2].address)).toBe(true);
    // 确认流使用的是 IPv6 通道返回的 socket。
    h.ws.emitMessage(dataFrame(1, [9, 8, 7]));
    await waitFor(() => v6Socket.received.length === 1);
    expect(Array.from(v6Socket.received[0])).toEqual([9, 8, 7]);
  });

  test('超过上限的 DNS 结果中只要含私网地址仍整单拒绝', async () => {
    const records: LookupRecord[] = [
      ...Array.from({ length: 17 }, (_, i) => ({ address: '93.184.216.' + (i + 1), family: 4 })),
      { address: '127.0.0.1', family: 4 },
    ];
    const h = newTest({
      lookup: async () => records,
      connectTcp: async () => {
        throw new Error('connect should not be called');
      },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));

    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('PRIVATE_ADDRESS');
    expect(h.connects).toHaveLength(0);
  });

  test('连接级协议错误：非法 JSON、未知 type、旧 connect 帧、非法 id、过短二进制帧、streamId=0', async () => {
    let h = newTest();
    let err: any;
    h.ws.emitMessage('not-json');
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    err = h.ws.jsonMessages().find((m) => m.type === 'error');
    expect(err.code).toBe('INVALID_JSON');
    expect(err.id).toBeUndefined();
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1002);

    h = newTest();
    h.ws.emitMessage(JSON.stringify({ type: 'hello' }));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    expect(h.ws.jsonMessages().find((m) => m.type === 'error').code).toBe('INVALID_MESSAGE');

    h = newTest();
    h.ws.emitMessage(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    expect(h.ws.jsonMessages().find((m) => m.type === 'error').code).toBe('INVALID_MESSAGE');

    h = newTest();
    h.ws.emitMessage(JSON.stringify({ type: 'open', id: 0, host: 'www.qq.com', port: 443 }));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    expect(h.ws.jsonMessages().find((m) => m.type === 'error').code).toBe('INVALID_MESSAGE');

    h = newTest();
    h.ws.emitMessage(new Uint8Array([1]));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    expect(h.ws.jsonMessages().find((m) => m.type === 'error').code).toBe('INVALID_MESSAGE');

    h = newTest();
    h.ws.emitMessage(new Uint8Array([0, 0, 0, 0, 1]));
    await waitFor(() => h.ws.jsonMessages().some((m) => m.type === 'error'));
    err = h.ws.jsonMessages().find((m) => m.type === 'error');
    expect(err.code).toBe('INVALID_MESSAGE');
    expect(err.id).toBeUndefined();
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1002);
  });

  test('尚未 opened 就给某条流发数据 → 该流 NOT_CONNECTED 并被清理', async () => {
    let releaseLookup: ((records: LookupRecord[]) => void) | null = null;
    const h = newTest({
      lookup: () => new Promise<LookupRecord[]>((res) => {
        releaseLookup = res;
      }),
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    await waitFor(() => releaseLookup !== null);
    h.ws.emitMessage(dataFrame(1, [4, 5]));
    await awaitFrame(h, (m) => m.type === 'error' && m.id === 1 && m.code === 'NOT_CONNECTED');
    releaseLookup!([]);
    await settle();
    expect(h.connects).toHaveLength(0);
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('新 open 的 streamId 重复 → STREAM_EXISTS；已有流仍可用', async () => {
    const h = newTest();
    const socket = await openAndAwaitOpened(h, 1);
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('STREAM_EXISTS');
    expect(h.lookups).toHaveLength(1);

    h.ws.emitMessage(dataFrame(1, [7]));
    await waitFor(() => socket.received.length === 1);
    expect(Array.from(socket.received[0])).toEqual([7]);
  });

  test('CONNECT_FAILED 与 CONNECT_TIMEOUT 是每条流的错误，连接不断开', async () => {
    let h = newTest({
      connectTcp: async () => {
        throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    let err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('CONNECT_FAILED');
    expect(h.ws.closeCalls).toHaveLength(0);

    h = newTest({
      connectTcp: () => new Promise<never>(() => {}),
      limits: { connectTimeoutMs: 40, handshakeTimeoutMs: 500 },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('CONNECT_TIMEOUT');
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('DNS 失败；升级后没有首条 open 的 10s 握手超时', async () => {
    let h = newTest({
      lookup: async () => { throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' }); },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    let err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('DNS_FAILED');
    expect(h.ws.closeCalls).toHaveLength(0);

    h = newTest({ limits: { handshakeTimeoutMs: 30, connectTimeoutMs: 200 } });
    await waitFor(() => h.ws.jsonMessages().some((m) => m.code === 'HANDSHAKE_TIMEOUT'));
    const error = h.ws.jsonMessages().find((m) => m.code === 'HANDSHAKE_TIMEOUT');
    expect(error.id).toBeUndefined();
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1008);
  });

  test('收到合法 open 后握手计时器停止，连接可以继续等待新的流', async () => {
    let releaseLookup: ((records: LookupRecord[]) => void) | null = null;
    const h = newTest({
      limits: { handshakeTimeoutMs: 30, connectTimeoutMs: 500 },
      lookup: () => new Promise<LookupRecord[]>((res) => { releaseLookup = res; }),
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    await new Promise((r) => setTimeout(r, 80));
    expect(h.ws.jsonMessages().some((m) => m.code === 'HANDSHAKE_TIMEOUT')).toBe(false);
    releaseLookup!([]);
    await settle();
  });

  test('多个地址优先 IPv4；第一个失败后继续下一个地址', async () => {
    const sockets: FakeRelaySocket[] = [];
    let first = true;
    const h = newTest({
      lookup: async () => [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: PUBLIC_V4, family: 4 },
      ],
      connectTcp: async (address) => {
        if (first) {
          first = false;
          expect(address).toBe(PUBLIC_V4);
          throw Object.assign(new Error('nope'), { code: 'ECONNREFUSED' });
        }
        const socket = new FakeRelaySocket();
        sockets.push(socket);
        return socket;
      },
    });
    await openAndAwaitOpened(h, 1);
    expect(h.connects.map((c) => c.address)).toEqual([
      PUBLIC_V4,
      '2606:2800:220:1:248:1893:25c8:1946',
    ]);
    expect(sockets).toHaveLength(1);
  });

  test('目标数据按 maxPayloadBytes 切片，每帧带发送流自己的 streamId', async () => {
    const h = newTest({ limits: { maxPayloadBytes: 64, handshakeTimeoutMs: 500 } });
    const socket = await openAndAwaitOpened(h, 3);
    socket.push(new Uint8Array(200).fill(7));
    await waitFor(() => h.ws.binaryMessages().length === 4);
    const decoded = h.ws.binaryMessages().map((b) => decodeDataFrame(b)!);
    expect(decoded.map((d) => d.payload.length)).toEqual([64, 64, 64, 8]);
    expect(decoded.every((d) => d.streamId === 3)).toBe(true);
  });

  test('二进制数据帧 payload 超过 maxPayloadBytes → close 1009；text 帧超过上限同样 1009', async () => {
    const h = newTest({ limits: { maxPayloadBytes: 256 } });
    await openAndAwaitOpened(h, 1);
    h.ws.emitMessage(encodeDataFrame(1, new Uint8Array(257)));
    await waitFor(() => h.ws.closeCalls.length > 0);
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1009);

    const h2 = newTest({ limits: { maxPayloadBytes: 256 } });
    await openAndAwaitOpened(h2, 1);
    h2.ws.emitMessage('x'.repeat(300));
    await waitFor(() => h2.ws.closeCalls.length > 0);
    expect(h2.ws.closeCalls.at(-1)?.code).toBe(1009);
  });

  test('有界写队列：超过高水位只给该 stream 发 BACKPRESSURE，连接不关', async () => {
    const h = newTest({ limits: { wsHighWaterBytes: 8, maxPayloadBytes: 1024 } });
    const socket = await openAndAwaitOpened(h, 1);
    h.ws.emitMessage(dataFrame(1, new Uint8Array(6)));
    h.ws.emitMessage(dataFrame(1, new Uint8Array(6)));
    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 1);
    expect(err.code).toBe('BACKPRESSURE');
    expect(h.ws.closeCalls).toHaveLength(0);
    expect(socket.closed).toBe(true);

    // 连接还可以继续给别的流用。
    const s2 = await openAndAwaitOpened(h, 2);
    expect(s2).not.toBeNull();
  });

  test('目标 EOF 发 fin（不关 WS）；目标读错误只 TARGET_ERROR 该 stream', async () => {
    const h = newTest();
    const s1 = await openAndAwaitOpened(h, 1);
    s1.end();
    const fin = await awaitFrame(h, (m) => m.type === 'fin' && m.id === 1);
    expect(fin).toBeTruthy();
    expect(h.ws.closeCalls).toHaveLength(0);

    const s2 = await openAndAwaitOpened(h, 2);
    s2.fail(new Error('boom'));
    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 2);
    expect(err.code).toBe('TARGET_ERROR');
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('client fin 只关闭对应流，其他流继续使用；未知 streamId 的帧被忽略', async () => {
    const h = newTest();
    const s1 = await openAndAwaitOpened(h, 1);
    const s2 = await openAndAwaitOpened(h, 2);

    h.ws.emitMessage(new Uint8Array([0, 0, 0, 99, 1, 2])); // 未知 stream 99
    await settle();
    expect(h.ws.closeCalls).toHaveLength(0);

    h.ws.emitMessage(JSON.stringify({ type: 'fin', id: 1 }));
    await waitFor(() => s1.closed === true);
    expect(s2.closed).toBe(false);

    h.ws.emitMessage(dataFrame(2, [42]));
    await waitFor(() => s2.received.length === 1);
    expect(Array.from(s2.received[0])).toEqual([42]);
    expect(h.ws.closeCalls).toHaveLength(0);
  });

  test('maxStreamsPerConnection：超限的 open 返回 STREAM_LIMIT', async () => {
    const h = newTest({ limits: { maxStreamsPerConnection: 2 } });
    const s1 = await openAndAwaitOpened(h, 1);
    const s2 = await openAndAwaitOpened(h, 2);
    expect(s1).not.toBe(s2);
    h.ws.emitMessage(JSON.stringify(openMessage(3)));
    const err = await awaitFrame(h, (m) => m.type === 'error' && m.id === 3);
    expect(err.code).toBe('STREAM_LIMIT');
    expect(h.lookups).toHaveLength(2);
  });

  test('连续的多条 open 可以在同一条连接上并行建连', async () => {
    const releases: Array<() => void> = [];
    const h = newTest({
      lookup: async () => {
        await new Promise<void>((resolve) => { releases.push(resolve); });
        return [{ address: PUBLIC_V4, family: 4 }];
      },
    });
    h.ws.emitMessage(JSON.stringify(openMessage(1)));
    h.ws.emitMessage(JSON.stringify(openMessage(2)));
    await waitFor(() => releases.length === 2);
    releases.forEach((release) => release());
    await waitFor(() => {
      const types = h.ws.jsonMessages().filter((m) => m.type === 'opened');
      return types.length === 2 && types.some((m) => m.id === 1) && types.some((m) => m.id === 2);
    });
  });

  test('默认限制来自 config 的 LIMITS（Worker 没有心跳 timer）', () => {
    expect(LIMITS.maxPayloadBytes).toBe(32 * 1024);
    expect(LIMITS.handshakeTimeoutMs).toBe(10_000);
    expect(LIMITS.maxStreamsPerConnection).toBe(64);
  });
});
