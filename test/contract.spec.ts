import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

import { DEFAULT_ALLOWED_PORTS, DEFAULT_COLAMS, LIMITS } from '../src/shared/config.js';
import { MAX_STREAM_ID, STREAM_HEADER_BYTES } from '../src/worker/frames.js';
import { CONNECTION_ERROR_CODES, STREAM_ERROR_CODES } from '../src/worker/tunnel.js';

const contract = JSON.parse(
  readFileSync(new URL('../protocol.json', import.meta.url), 'utf8'),
) as Record<string, any>;

describe('统一多路复用协议契约（Cloudflare Workers 服务端）', () => {
  test('protocol.json 与实现常量一致', () => {
    expect(contract.version).toBeUndefined();
    expect(contract.name).toBe('relay-unified-tunnel');
    expect(contract.path).toBe('/tunnel');
    expect(contract.colamsHeader).toBe('x-relay-colams');
    expect(DEFAULT_COLAMS).toBe(contract.defaultColams);
    expect(contract.perMessageDeflate).toBe(false);
    expect(STREAM_HEADER_BYTES).toBe(contract.headerBytes);
    expect(contract.streamIdMin).toBe(1);
    expect(MAX_STREAM_ID).toBe(contract.streamIdMax);
    expect(LIMITS.maxPayloadBytes).toBe(contract.maxPayloadBytes);
    expect(contract.maxMessageBytes).toBe(contract.maxPayloadBytes + contract.headerBytes);
    expect(LIMITS.maxStreamsPerConnection).toBe(contract.maxStreamsPerConnection);
    expect(LIMITS.handshakeTimeoutMs).toBe(contract.handshakeTimeoutMs);
    expect(LIMITS.connectTimeoutMs).toBe(contract.connectTimeoutMs);
    expect(LIMITS.wsHighWaterBytes).toBe(contract.wsHighWaterBytes);
    expect(LIMITS.maxAddressesPerHost).toBe(contract.maxAddressesPerHost);
    expect([...DEFAULT_ALLOWED_PORTS.split(',').map(Number)]).toEqual(contract.defaultAllowedPorts);
    expect([...STREAM_ERROR_CODES]).toEqual(contract.streamErrorCodes);
    expect([...CONNECTION_ERROR_CODES]).toEqual(contract.connectionErrorCodes);
    expect(contract.connectionErrorCloseCodes).toMatchObject({
      INVALID_JSON: 1002,
      INVALID_MESSAGE: 1002,
      HANDSHAKE_TIMEOUT: 1008,
      INTERNAL_ERROR: 1011,
    });
  });
});
