import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeQrMatrix, qrMatrixToSvg } from "./qr";
import { formatSetupKey, totpOtpAuthUri } from "./totp";

const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const ECC_PER_BLOCK_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGNMENT_CENTERS = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
] as const;

function moduleAt(matrix: readonly string[], x: number, y: number): boolean {
  return matrix[y][x] === "1";
}

function expectFinder(matrix: readonly string[], left: number, top: number): void {
  const size = matrix.length;
  for (let y = -1; y <= 7; y += 1) {
    for (let x = -1; x <= 7; x += 1) {
      const moduleX = left + x;
      const moduleY = top + y;
      if (moduleX < 0 || moduleX >= size || moduleY < 0 || moduleY >= size) continue;
      if (x >= 0 && x <= 6 && y >= 0 && y <= 6) {
        const distance = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        expect(moduleAt(matrix, moduleX, moduleY), `finder ${left},${top} at ${x},${y}`).toBe(distance !== 2);
      } else {
        expect(moduleAt(matrix, moduleX, moduleY), `separator ${left},${top} at ${x},${y}`).toBe(false);
      }
    }
  }
}

type Position = readonly [number, number];

function formatPositions(size: number): readonly [readonly Position[], readonly Position[]] {
  const first: Position[] = [];
  for (let index = 0; index <= 5; index += 1) first.push([8, index]);
  first.push([8, 7], [8, 8], [7, 8]);
  for (let index = 9; index < 15; index += 1) first.push([14 - index, 8]);

  const second: Position[] = [];
  for (let index = 0; index < 8; index += 1) second.push([size - 1 - index, 8]);
  for (let index = 8; index < 15; index += 1) second.push([8, size - 15 + index]);
  return [first, second];
}

function readFormat(matrix: readonly string[], positions: readonly Position[]): number {
  let value = 0;
  for (let index = 0; index < 15; index += 1) {
    if (moduleAt(matrix, positions[index][0], positions[index][1])) {
      value |= 1 << index;
    }
  }
  return value;
}

function bch15Syndrome(codeword: number): number {
  let remainder = codeword;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if (((remainder >>> bit) & 1) !== 0) {
      remainder ^= 0x537 << (bit - 10);
    }
  }
  return remainder & 0x3ff;
}

function readFormatMask(matrix: readonly string[]): number {
  const size = matrix.length;
  const [first, second] = formatPositions(size);
  const encoded = readFormat(matrix, first);
  expect(readFormat(matrix, second), "both format copies agree").toBe(encoded);
  const plain = encoded ^ 0x5412;
  expect(bch15Syndrome(plain), "format BCH(15,5) syndrome").toBe(0);
  const mask = plain >>> 10;
  expect(mask).toBeGreaterThanOrEqual(0);
  expect(mask).toBeLessThan(8);
  return mask;
}

function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: throw new Error("bad mask");
  }
}

function buildFunctionMap(size: number, version: number): boolean[][] {
  const functions = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const mark = (x: number, y: number) => {
    if (x >= 0 && x < size && y >= 0 && y < size) functions[y][x] = true;
  };
  const markFinderArea = (centerX: number, centerY: number) => {
    for (let y = centerY - 4; y <= centerY + 4; y += 1) {
      for (let x = centerX - 4; x <= centerX + 4; x += 1) mark(x, y);
    }
  };
  markFinderArea(3, 3);
  markFinderArea(size - 4, 3);
  markFinderArea(3, size - 4);

  const centers = ALIGNMENT_CENTERS[version - 1];
  const last = centers.length - 1;
  for (let xIndex = 0; xIndex < centers.length; xIndex += 1) {
    for (let yIndex = 0; yIndex < centers.length; yIndex += 1) {
      if ((xIndex === 0 && yIndex === 0) || (xIndex === last && yIndex === 0) || (xIndex === 0 && yIndex === last)) continue;
      for (let y = centers[yIndex] - 2; y <= centers[yIndex] + 2; y += 1) {
        for (let x = centers[xIndex] - 2; x <= centers[xIndex] + 2; x += 1) mark(x, y);
      }
    }
  }

  for (let index = 0; index < size; index += 1) {
    mark(index, 6);
    mark(6, index);
  }
  for (const [x, y] of formatPositions(size)[0]) mark(x, y);
  for (const [x, y] of formatPositions(size)[1]) mark(x, y);
  mark(8, size - 8);
  if (version >= 7) {
    for (let index = 0; index < 18; index += 1) {
      const a = size - 11 + (index % 3);
      const b = Math.floor(index / 3);
      mark(a, b);
      mark(b, a);
    }
  }
  return functions;
}

function extractCodewords(matrix: readonly string[], version: number): number[] {
  const size = matrix.length;
  const mask = readFormatMask(matrix);
  const total = TOTAL_CODEWORDS[version - 1];
  const functionMap = buildFunctionMap(size, version);
  const bytes: number[] = [];
  let bitIndex = 0;
  let current = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let column = 0; column < 2; column += 1) {
        const x = right - column;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (functionMap[y][x]) continue;
        let dark = moduleAt(matrix, x, y);
        if (maskApplies(mask, x, y)) dark = !dark;
        current = (current << 1) | (dark ? 1 : 0);
        bitIndex += 1;
        if (bitIndex % 8 === 0) {
          bytes.push(current);
          current = 0;
          if (bytes.length === total) return bytes;
        }
      }
    }
  }
  throw new Error(`matrix yielded ${bytes.length} codewords, expected ${total}`);
}

function gfTables(): { exp: number[]; log: number[] } {
  const exp = Array<number>(512).fill(0);
  const log = Array<number>(256).fill(0);
  let value = 1;
  for (let index = 0; index < 255; index += 1) {
    exp[index] = value;
    log[value] = index;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let index = 255; index < 512; index += 1) exp[index] = exp[index - 255];
  return { exp, log };
}

function gfMultiply(left: number, right: number, tables: { exp: number[]; log: number[] }): number {
  if (left === 0 || right === 0) return 0;
  return tables.exp[tables.log[left] + tables.log[right]];
}

function reedSolomonSyndromes(codeword: readonly number[], degree: number): number[] {
  const tables = gfTables();
  const out: number[] = [];
  for (let root = 0; root < degree; root += 1) {
    let evaluation = 0;
    for (const byte of codeword) {
      evaluation = gfMultiply(evaluation, tables.exp[root], tables) ^ byte;
    }
    out.push(evaluation);
  }
  return out;
}

function expectValidReedSolomon(matrix: readonly string[], version: number): void {
  const extracted = extractCodewords(matrix, version);
  const blockCount = BLOCKS_M[version - 1];
  const eccLength = ECC_PER_BLOCK_M[version - 1];
  const totalData = TOTAL_CODEWORDS[version - 1] - blockCount * eccLength;
  const shortLength = Math.floor(totalData / blockCount);
  const longCount = totalData % blockCount;
  const lengths = Array.from({ length: blockCount }, (_, index) => shortLength + (index >= blockCount - longCount ? 1 : 0));
  const dataBlocks = lengths.map(() => Array<number>(0));

  let cursor = 0;
  for (let index = 0; index < Math.max(...lengths); index += 1) {
    for (let block = 0; block < blockCount; block += 1) {
      if (index < lengths[block]) {
        dataBlocks[block].push(extracted[cursor]);
        cursor += 1;
      }
    }
  }
  expect(cursor).toBe(totalData);

  const eccBlocks = lengths.map(() => Array<number>(0));
  for (let index = 0; index < eccLength; index += 1) {
    for (let block = 0; block < blockCount; block += 1) {
      eccBlocks[block].push(extracted[cursor]);
      cursor += 1;
    }
  }
  expect(cursor).toBe(extracted.length);

  for (let block = 0; block < blockCount; block += 1) {
    const codeword = [...dataBlocks[block], ...eccBlocks[block]];
    const syndromes = reedSolomonSyndromes(codeword, eccLength);
    expect(syndromes, `RS syndromes for version ${version} block ${block}`).toEqual(Array(eccLength).fill(0));
  }
}

describe("zero-dependency QR encoder", () => {
  it("encodes exact square matrices without a quiet zone at the expected versions", () => {
    const cases: [number, number][] = [
      [0, 1], [14, 1], [15, 2], [26, 2], [27, 3], [42, 3], [43, 4],
      [62, 4], [63, 5], [84, 5], [85, 6], [106, 6], [107, 7], [122, 7],
      [123, 8], [152, 8], [153, 9], [180, 9], [181, 10], [213, 10],
    ];
    for (const [length, version] of cases) {
      const matrix = encodeQrMatrix("A".repeat(length));
      expect(matrix.length, `${length} bytes`).toBe(version * 4 + 17);
      expect(new Set(matrix.map((row) => row.length)).size).toBe(1);
      expect(matrix.every((row) => row.length === matrix.length && /^[01]+$/.test(row))).toBe(true);
    }
    expect(() => encodeQrMatrix("A".repeat(214))).toThrow(RangeError);
  });

  it("draws finder, separator, timing, alignment, dark and format modules exactly", () => {
    for (let version = 1; version <= 10; version += 1) {
      const firstLengthInVersion = [1, 15, 27, 43, 63, 85, 107, 123, 153, 181][version - 1];
      const matrix = encodeQrMatrix("x".repeat(firstLengthInVersion));
      const size = matrix.length;
      expectFinder(matrix, 0, 0);
      expectFinder(matrix, size - 7, 0);
      expectFinder(matrix, 0, size - 7);
      for (let x = 8; x < size - 8; x += 1) {
        expect(moduleAt(matrix, x, 6), `horizontal timing v${version} x${x}`).toBe(x % 2 === 0);
        expect(moduleAt(matrix, 6, x), `vertical timing v${version} x${x}`).toBe(x % 2 === 0);
      }
      expect(moduleAt(matrix, 8, size - 8)).toBe(true);
      readFormatMask(matrix);

      for (const cx of ALIGNMENT_CENTERS[version - 1]) {
        for (const cy of ALIGNMENT_CENTERS[version - 1]) {
          const overlapsFinder = (Math.abs(cx - 3) <= 4 && Math.abs(cy - 3) <= 4) ||
            (Math.abs(cx - (size - 4)) <= 4 && Math.abs(cy - 3) <= 4) ||
            (Math.abs(cx - 3) <= 4 && Math.abs(cy - (size - 4)) <= 4);
          if (overlapsFinder) continue;
          for (let y = -2; y <= 2; y += 1) {
            for (let x = -2; x <= 2; x += 1) {
              expect(moduleAt(matrix, cx + x, cy + y), `alignment v${version}`).toBe(Math.max(Math.abs(x), Math.abs(y)) !== 1);
            }
          }
        }
      }
    }
  });

  it("produces zero Reed-Solomon syndromes on every block of a version 10 matrix", () => {
    expectValidReedSolomon(encodeQrMatrix(`otpauth://totp/Nultron:${encodeURIComponent("person@example.com")}?secret=ABCDEF234567&issuer=Nultron${"x".repeat(110)}`), 10);
  });

  it("produces zero Reed-Solomon syndromes at every supported version boundary", () => {
    const lengths = [0, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213];
    for (const length of lengths) {
      const matrix = encodeQrMatrix("A".repeat(length));
      expectValidReedSolomon(matrix, (matrix.length - 17) / 4);
    }
  });


  it("keeps every encoded block mathematically valid for arbitrary printable ASCII within capacity", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 32, max: 126 }), { minLength: 0, maxLength: 213 }).map((codes) => String.fromCharCode(...codes)),
        (text) => {
          const matrix = encodeQrMatrix(text);
          const version = Math.floor((matrix.length - 17) / 4);
          expectValidReedSolomon(matrix, version);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("formats the manual setup key in four-character groups", () => {
    expect(formatSetupKey("ABCDEFGHIJKLMNOP")).toBe("ABCD EFGH IJKL MNOP");
    expect(formatSetupKey("ABC")).toBe("ABC");
    expect(formatSetupKey("")).toBe("");
  });

  it("builds standards-shaped otpauth URIs for realistic account names", () => {
    expect(totpOtpAuthUri("Nultron", "person@example.com", "ABCDEF234567")).toBe(
      "otpauth://totp/Nultron:person%40example.com?secret=ABCDEF234567&issuer=Nultron&algorithm=SHA1&digits=6&period=30",
    );
    expect(totpOtpAuthUri("Nultron", "user name+tag@example.co.id", "ABC")).toContain(
      "otpauth://totp/Nultron:user%20name%2Btag%40example.co.id?secret=ABC",
    );
  });

  it("keeps otpauth URI escaping correct for arbitrary printable ASCII issuers and accounts", () => {
    const text = fc.array(fc.integer({ min: 32, max: 126 }), { minLength: 1, maxLength: 32 }).map((codes) => String.fromCharCode(...codes));
    fc.assert(
      fc.property(text, text, (issuer, account) => {
        const uri = totpOtpAuthUri(issuer, account, "ABCDEF234567");
        expect(uri.startsWith(`otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?`)).toBe(true);
        expect(uri).toContain("secret=ABCDEF234567");
        expect(uri).toContain(`issuer=${encodeURIComponent(issuer)}`);
        expect(uri).toContain("algorithm=SHA1&digits=6&period=30");
      }),
    );
  });

  it("renders CSP-safe SVG with a white scanning background and one dark-module path", () => {
    const matrix = encodeQrMatrix("otpauth://totp/Nultron:person%40example.com?secret=ABCDEF234567&issuer=Nultron");
    const svg = qrMatrixToSvg(matrix, { label: "Authenticator setup <QR>" });
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" role="img"');
    expect(svg).toContain('aria-label="Authenticator setup &lt;QR&gt;"');
    expect((svg.match(/<rect /g) ?? []).length).toBe(1);
    expect((svg.match(/<path /g) ?? []).length).toBe(1);
    expect(svg).toContain('fill="#fff"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).not.toContain("<script");
    expect(() => qrMatrixToSvg(["010", "101"])).toThrow(TypeError);
  });
});
