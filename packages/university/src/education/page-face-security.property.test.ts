import { performance } from "node:perf_hooks";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readPagePng } from "./page-face";

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const name = Buffer.from(type, "ascii");
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0);
  return Buffer.concat([length, name, data, checksum]);
}

function pngWithIdat(width: number, height: number, idat: Buffer): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", idat),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

describe("page face decompression bounds", () => {
  it("rejects a declared-small PNG decompression bomb without expanding it", () => {
    const inflatedBomb = Buffer.alloc(200 * 1024 * 1024);
    const compressedBomb = deflateSync(inflatedBomb);
    expect(compressedBomb.length).toBeLessThan(1024 * 1024);
    const png = pngWithIdat(1, 1, compressedBomb);

    const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    const result = readPagePng(png);
    const elapsedMs = performance.now() - started;
    const rssGrowth = process.memoryUsage().rss - rssBefore;

    expect(result).toBe("");
    expect(elapsedMs).toBeLessThan(1000);
    expect(rssGrowth).toBeLessThan(64 * 1024 * 1024);
  });
});
