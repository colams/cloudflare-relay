/** 统一多路复用隧道协议的二进制数据帧编解码。 */

export const STREAM_HEADER_BYTES = 4;
export const MAX_STREAM_ID = 0xffffffff;

export interface DecodedDataFrame {
  streamId: number;
  payload: Uint8Array;
}

export function isValidStreamId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_STREAM_ID
  );
}

/** 二进制数据帧：[4 字节 streamId 大端][payload]。 */
export function encodeDataFrame(streamId: number, payload: Uint8Array): Uint8Array {
  if (!isValidStreamId(streamId)) throw new RangeError('invalid stream id');
  const frame = new Uint8Array(STREAM_HEADER_BYTES + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, streamId, false);
  frame.set(payload, STREAM_HEADER_BYTES);
  return frame;
}

export function decodeDataFrame(frame: Uint8Array): DecodedDataFrame | null {
  if (frame.byteLength < STREAM_HEADER_BYTES) return null;
  const streamId = new DataView(frame.buffer, frame.byteOffset, STREAM_HEADER_BYTES).getUint32(0, false);
  // streamId 必须是 1..4294967295；0 是非法 id，交给连接级 INVALID_MESSAGE 处理。
  if (!isValidStreamId(streamId)) throw new RangeError('invalid stream id');
  return { streamId, payload: frame.subarray(STREAM_HEADER_BYTES) };
}
