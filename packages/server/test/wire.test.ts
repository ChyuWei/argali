import { describe, expect, it } from "vitest";
import {
  FrameDecoder,
  FrameKind,
  decodeCreditPayload,
  decodeResizePayload,
  encodeCreditFrame,
  encodeFrame,
  encodeResizeFrame,
} from "../src/herdr/wire.js";

describe("herdr-core framed wire codec", () => {
  it("round-trips DATA, CREDIT, and RESIZE frames across arbitrary split chunks", () => {
    const f1 = encodeFrame(0, FrameKind.DATA, Buffer.from('{"ok":true}', "utf8"));
    const f2 = encodeResizeFrame(7, 120, 40);
    const f3 = encodeCreditFrame(7, 4096);
    const combined = Buffer.concat([f1, f2, f3]);

    const decoder = new FrameDecoder();
    const out = [];
    // Feed 3 bytes at a time to stress streaming reassembly.
    for (let i = 0; i < combined.byteLength; i += 3) {
      out.push(...decoder.push(combined.subarray(i, i + 3)));
    }

    expect(out).toHaveLength(3);
    expect(out[0].channel).toBe(0);
    expect(out[0].kind).toBe(FrameKind.DATA);
    expect(out[0].payload.toString("utf8")).toBe('{"ok":true}');

    expect(out[1].channel).toBe(7);
    expect(out[1].kind).toBe(FrameKind.RESIZE);
    expect(decodeResizePayload(out[1].payload)).toEqual({ cols: 120, rows: 40 });

    expect(out[2].channel).toBe(7);
    expect(out[2].kind).toBe(FrameKind.CREDIT);
    expect(decodeCreditPayload(out[2].payload)).toBe(4096);
  });
});
