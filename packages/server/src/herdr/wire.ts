/**
 * Byte-exact implementation of herdr-core framed wire protocol.
 * Reference: herdr-core/crates/herdr-core/src/wire.rs
 * Frame layout: [channel u32 LE][kind u8][len u32 LE][payload]
 */

export const FRAME_HEADER_SIZE = 9;
export const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024; // 16 MiB

export const FrameKind = {
  DATA: 0,
  CREDIT: 1,
  CLOSE: 2,
  RESIZE: 3,
  FOCUS: 4,
  FACTS: 5,
  AUTOMATIC_INPUT: 6,
} as const;

export type FrameKindValue = (typeof FrameKind)[keyof typeof FrameKind];

export interface WireFrame {
  channel: number;
  kind: number;
  payload: Buffer;
}

export function encodeFrame(channel: number, kind: number, payload: Buffer | Uint8Array = Buffer.alloc(0)): Buffer {
  if (payload.byteLength > MAX_FRAME_PAYLOAD) {
    throw new Error(`Frame payload ${payload.byteLength} exceeds max ${MAX_FRAME_PAYLOAD}`);
  }
  const buf = Buffer.allocUnsafe(FRAME_HEADER_SIZE + payload.byteLength);
  buf.writeUInt32LE(channel >>> 0, 0);
  buf.writeUInt8(kind & 0xff, 4);
  buf.writeUInt32LE(payload.byteLength >>> 0, 5);
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(buf, FRAME_HEADER_SIZE);
  }
  return buf;
}

export function encodeCreditFrame(channel: number, consumedBytes: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(consumedBytes >>> 0, 0);
  return encodeFrame(channel, FrameKind.CREDIT, payload);
}

export function encodeResizeFrame(channel: number, cols: number, rows: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt16LE(cols & 0xffff, 0);
  payload.writeUInt16LE(rows & 0xffff, 2);
  return encodeFrame(channel, FrameKind.RESIZE, payload);
}

export function decodeResizePayload(payload: Buffer): { cols: number; rows: number } {
  if (payload.byteLength < 4) {
    throw new Error(`Invalid RESIZE payload length: ${payload.byteLength}`);
  }
  return {
    cols: payload.readUInt16LE(0),
    rows: payload.readUInt16LE(2),
  };
}

export function decodeCreditPayload(payload: Buffer): number {
  if (payload.byteLength < 4) {
    throw new Error(`Invalid CREDIT payload length: ${payload.byteLength}`);
  }
  return payload.readUInt32LE(0);
}

/**
 * Streaming decoder for arbitrary TCP/Unix-socket chunk boundaries.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): WireFrame[] {
    if (chunk.byteLength === 0) return [];
    this.buffer = this.buffer.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: WireFrame[] = [];

    while (this.buffer.byteLength >= FRAME_HEADER_SIZE) {
      const channel = this.buffer.readUInt32LE(0);
      const kind = this.buffer.readUInt8(4);
      const len = this.buffer.readUInt32LE(5);
      if (len > MAX_FRAME_PAYLOAD) {
        throw new Error(`Frame of ${len} bytes exceeds ${MAX_FRAME_PAYLOAD}`);
      }
      const total = FRAME_HEADER_SIZE + len;
      if (this.buffer.byteLength < total) {
        break;
      }
      const payload = Buffer.from(this.buffer.subarray(FRAME_HEADER_SIZE, total));
      this.buffer = this.buffer.subarray(total);
      frames.push({ channel, kind, payload });
    }

    return frames;
  }
}
