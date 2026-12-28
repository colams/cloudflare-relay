import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

import { canonicalizeHost, isHostAllowed } from '../src/shared/host-policy.js';
import { isPublicAddress } from '../src/shared/ip.js';

interface HostVector { input: unknown; expected: string | null }
interface AllowedVector { host: string; suffixes: string[] | null; expected: boolean }
interface IpVector { address: string; expected: boolean }

const vectors = JSON.parse(
  readFileSync(new URL('../security-vectors.json', import.meta.url), 'utf8'),
) as { canonicalizeHost: HostVector[]; isHostAllowed: AllowedVector[]; isPublicAddress: IpVector[] };

describe('安全契约测试向量（与 koyeb-relay / relay-desktop 共用同一份 security-vectors.json）', () => {
  test('canonicalizeHost 向量', () => {
    for (const item of vectors.canonicalizeHost) {
      expect(canonicalizeHost(item.input), JSON.stringify(item.input)).toBe(item.expected);
    }
  });

  test('isHostAllowed 后缀白名单向量', () => {
    for (const item of vectors.isHostAllowed) {
      expect(isHostAllowed(item.host, item.suffixes), item.host).toBe(item.expected);
    }
  });

  test('isPublicAddress 公网/私网判定向量', () => {
    for (const item of vectors.isPublicAddress) {
      expect(isPublicAddress(item.address), item.address).toBe(item.expected);
    }
  });
});
