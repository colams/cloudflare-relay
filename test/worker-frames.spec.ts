import { describe, expect, test } from 'vitest';

import {
  MAX_STREAM_ID,
  STREAM_HEADER_BYTES,
  decodeDataFrame,
  encodeDataFrame,
  isValidStreamId,
} from '../src/worker/frames.js';

describe('统一多路复用隧道数据帧', () => {
  test('encodeDataFrame 写入 4 字节大端 streamId 并保留 payload', () => {
    const frame = encodeDataFrame(0x01020304, new Uint8Array([9, 8, 7]));
    expect(STREAM_HEADER_BYTES).toBe(4);
    expect(Array.from(frame.slice(0, 4))).toEqual([1, 2, 3, 4]);
    expect(Array.from(frame.slice(4))).toEqual([9, 8, 7]);
    expect(decodeDataFrame(frame)).toEqual({
      streamId: 0x01020304,
      payload: expect.any(Uint8Array),
    });
  });

  test('decodeDataFrame 返回 payload 子视图且偏移正确', () => {
    const backing = new Uint8Array([99, 0, 0, 0, 5, 1, 2, 3, 88]);
    const decoded = decodeDataFrame(backing.subarray(1, 8));
    expect(decoded?.streamId).toBe(5);
    expect(Array.from(decoded!.payload)).toEqual([1, 2, 3]);
  });

  test('空 payload 也可编码；不足 4 字节的帧解码为 null', () => {
    expect(Array.from(encodeDataFrame(7, new Uint8Array()))).toEqual([0, 0, 0, 7]);
    expect(decodeDataFrame(new Uint8Array([0, 0, 0]))).toBeNull();
    expect(decodeDataFrame(new Uint8Array())).toBeNull();
  });

  test('streamId 只接受 1..0xffffffff 的整数', () => {
    expect(isValidStreamId(1)).toBe(true);
    expect(isValidStreamId(MAX_STREAM_ID)).toBe(true);
    expect(isValidStreamId(0)).toBe(false);
    expect(isValidStreamId(-1)).toBe(false);
    expect(isValidStreamId(MAX_STREAM_ID + 1)).toBe(false);
    expect(isValidStreamId(1.5)).toBe(false);
    expect(isValidStreamId('1')).toBe(false);
    expect(isValidStreamId(Number.NaN)).toBe(false);
    expect(() => encodeDataFrame(0, new Uint8Array())).toThrow(/invalid stream id/);
  });

  test('decodeDataFrame 拒绝 streamId=0（连接级 INVALID_MESSAGE）', () => {
    expect(() => decodeDataFrame(new Uint8Array([0, 0, 0, 0, 9]))).toThrow(/invalid stream id/);
    expect(decodeDataFrame(new Uint8Array([0, 0, 0, 1, 9]))?.streamId).toBe(1);
  });
});
