/**
 * A small ISO/IEC 18004 QR encoder, written here because the portal's setup secret must never be
 * sent to a rendering service and the portal otherwise has no image library. Byte mode only,
 * error-correction level M, versions 1 through 10 (213 UTF-8 bytes in version 10).
 *
 * The implementation follows the standard exactly rather than "enough for a camera": data bits are
 * padded in the codeword stream, Reed-Solomon blocks are split and interleaved, version and format
 * information are written, and one of the eight masks is chosen by the ISO penalty rules.
 *
 * Portions derive from Project Nayuki's MIT-licensed QR Code generator library
 * (https://www.nayuki.io/page/qr-code-generator-library), copyright (c) Project Nayuki:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * including without limitation the rights to use, copy, modify, merge, publish, distribute,
 * sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions: the above copyright notice and this
 * permission notice shall be included in all copies or substantial portions of the Software. The
 * Software is provided "as is", without warranty of any kind, express or implied.
 */

const TOTAL_CODEWORDS = Object.freeze([26, 44, 70, 100, 134, 172, 196, 242, 292, 346]);
const ECC_CODEWORDS_PER_BLOCK_M = Object.freeze([10, 16, 26, 18, 24, 16, 18, 22, 22, 26]);
const ERROR_CORRECTION_BLOCKS_M = Object.freeze([1, 1, 1, 2, 2, 4, 4, 4, 5, 5]);
const ALIGNMENT_CENTERS = Object.freeze([
  Object.freeze([] as readonly number[]),
  Object.freeze([6, 18]),
  Object.freeze([6, 22]),
  Object.freeze([6, 26]),
  Object.freeze([6, 30]),
  Object.freeze([6, 34]),
  Object.freeze([6, 22, 38]),
  Object.freeze([6, 24, 42]),
  Object.freeze([6, 26, 46]),
  Object.freeze([6, 28, 50]),
]);

const FORMAT_MASK_BITS = 0x5412;
const FORMAT_GENERATOR = 0x537;
const VERSION_GENERATOR = 0x1f25;

function sizeFor(version: number): number {
  return version * 4 + 17;
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let index = length - 1; index >= 0; index -= 1) {
    bits.push((value >>> index) & 1);
  }
}

function bytesFromBits(bits: readonly number[]): number[] {
  const out: number[] = [];
  for (let index = 0; index < bits.length; index += 8) {
    let value = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value << 1) | bits[index + bit];
    }
    out.push(value);
  }
  return out;
}

/** Multiplication in GF(256) modulo the QR primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d). */
function gfMultiply(left: number, right: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    if (((right >>> bit) & 1) !== 0) {
      product ^= left;
    }
  }
  return product & 0xff;
}

const divisorCache = new Map<number, readonly number[]>();

/** The generator polynomial of `degree` roots, coefficients ordered for the remainder loop below. */
function reedSolomonDivisor(degree: number): readonly number[] {
  const cached = divisorCache.get(degree);
  if (cached) {
    return cached;
  }
  const result = Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let index = 0; index < degree; index += 1) {
    for (let coefficient = 0; coefficient < degree; coefficient += 1) {
      result[coefficient] = gfMultiply(result[coefficient], root);
      if (coefficient + 1 < degree) {
        result[coefficient] ^= result[coefficient + 1];
      }
    }
    root = gfMultiply(root, 2);
  }
  const frozen = Object.freeze([...result]);
  divisorCache.set(degree, frozen);
  return frozen;
}

function reedSolomonRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() ?? 0);
    result.push(0);
    for (let index = 0; index < divisor.length; index += 1) {
      result[index] ^= gfMultiply(divisor[index], factor);
    }
  }
  return result;
}

function encodeDataCodewords(text: string, version: number): number[] {
  const input = Buffer.from(text, "utf8");
  const dataCapacity = TOTAL_CODEWORDS[version - 1] - ECC_CODEWORDS_PER_BLOCK_M[version - 1] * ERROR_CORRECTION_BLOCKS_M[version - 1];
  const countBits = version <= 9 ? 8 : 16;
  if (input.length >= 1 << countBits) {
    throw new RangeError("QR byte input is too long for this version");
  }

  const bits: number[] = [];
  appendBits(bits, 0b0100, 4); // Byte mode.
  appendBits(bits, input.length, countBits);
  for (const byte of input) {
    appendBits(bits, byte, 8);
  }
  const capacityBits = dataCapacity * 8;
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }
  const data = bytesFromBits(bits);
  for (let pad = 0; data.length < dataCapacity; pad += 1) {
    data.push(pad % 2 === 0 ? 0xec : 0x11);
  }
  return data;
}

function chooseVersion(byteLength: number): number {
  for (let version = 1; version <= 10; version += 1) {
    const countBits = version <= 9 ? 8 : 16;
    const dataCapacity = TOTAL_CODEWORDS[version - 1] - ECC_CODEWORDS_PER_BLOCK_M[version - 1] * ERROR_CORRECTION_BLOCKS_M[version - 1];
    if (4 + countBits + byteLength * 8 <= dataCapacity * 8) {
      return version;
    }
  }
  throw new RangeError("QR byte input exceeds version 10 byte-mode capacity (213 bytes)");
}

function addErrorCorrectionAndInterleave(data: readonly number[], version: number): number[] {
  const blockCount = ERROR_CORRECTION_BLOCKS_M[version - 1];
  const eccLength = ECC_CODEWORDS_PER_BLOCK_M[version - 1];
  const divisor = reedSolomonDivisor(eccLength);
  const shortDataLength = Math.floor(data.length / blockCount);
  const longBlockCount = data.length % blockCount;
  const shortBlockCount = blockCount - longBlockCount;
  const blocks: { readonly data: number[]; readonly ecc: number[] }[] = [];

  let offset = 0;
  for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
    const length = shortDataLength + (blockIndex >= shortBlockCount ? 1 : 0);
    const blockData = [...data.slice(offset, offset + length)];
    offset += length;
    blocks.push({ data: blockData, ecc: reedSolomonRemainder(blockData, divisor) });
  }

  const result: number[] = [];
  const maxDataLength = shortDataLength + (longBlockCount === 0 ? 0 : 1);
  for (let index = 0; index < maxDataLength; index += 1) {
    for (const block of blocks) {
      if (index < block.data.length) {
        result.push(block.data[index]);
      }
    }
  }
  for (let index = 0; index < eccLength; index += 1) {
    for (const block of blocks) {
      result.push(block.ecc[index]);
    }
  }
  return result;
}

type MutableMatrix = boolean[][];
type FunctionMatrix = boolean[][];

function setFunctionModule(modules: MutableMatrix, functions: FunctionMatrix, x: number, y: number, dark: boolean): void {
  modules[y][x] = dark;
  functions[y][x] = true;
}

function drawFinderPattern(modules: MutableMatrix, functions: FunctionMatrix, centerX: number, centerY: number): void {
  const size = modules.length;
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const x = centerX + dx;
      const y = centerY + dy;
      if (x < 0 || x >= size || y < 0 || y >= size) {
        continue;
      }
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, functions, x, y, distance !== 2 && distance !== 4);
    }
  }
}

function drawAlignmentPattern(modules: MutableMatrix, functions: FunctionMatrix, centerX: number, centerY: number): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      setFunctionModule(
        modules,
        functions,
        centerX + dx,
        centerY + dy,
        Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
      );
    }
  }
}

function drawFormatBits(modules: MutableMatrix, functions: FunctionMatrix, mask: number): void {
  const size = modules.length;
  const data = mask; // Error-correction level M has format bits 00.
  let remainder = data;
  for (let index = 0; index < 10; index += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * FORMAT_GENERATOR);
  }
  const bits = ((data << 10) | remainder) ^ FORMAT_MASK_BITS;
  const bit = (index: number) => ((bits >>> index) & 1) !== 0;

  for (let index = 0; index <= 5; index += 1) {
    setFunctionModule(modules, functions, 8, index, bit(index));
  }
  setFunctionModule(modules, functions, 8, 7, bit(6));
  setFunctionModule(modules, functions, 8, 8, bit(7));
  setFunctionModule(modules, functions, 7, 8, bit(8));
  for (let index = 9; index < 15; index += 1) {
    setFunctionModule(modules, functions, 14 - index, 8, bit(index));
  }

  for (let index = 0; index < 8; index += 1) {
    setFunctionModule(modules, functions, size - 1 - index, 8, bit(index));
  }
  for (let index = 8; index < 15; index += 1) {
    setFunctionModule(modules, functions, 8, size - 15 + index, bit(index));
  }
  setFunctionModule(modules, functions, 8, size - 8, true); // The fixed dark module.
}

function drawVersionBits(modules: MutableMatrix, functions: FunctionMatrix, version: number): void {
  if (version < 7) {
    return;
  }
  const size = modules.length;
  let remainder = version;
  for (let index = 0; index < 12; index += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * VERSION_GENERATOR);
  }
  const bits = (version << 12) | remainder;
  for (let index = 0; index < 18; index += 1) {
    const dark = ((bits >>> index) & 1) !== 0;
    const a = size - 11 + (index % 3);
    const b = Math.floor(index / 3);
    setFunctionModule(modules, functions, a, b, dark);
    setFunctionModule(modules, functions, b, a, dark);
  }
}

function drawFunctionPatterns(version: number): { readonly modules: MutableMatrix; readonly functions: FunctionMatrix } {
  const size = sizeFor(version);
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const functions = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  drawFinderPattern(modules, functions, 3, 3);
  drawFinderPattern(modules, functions, size - 4, 3);
  drawFinderPattern(modules, functions, 3, size - 4);

  const centers = ALIGNMENT_CENTERS[version - 1];
  const last = centers.length - 1;
  for (let xIndex = 0; xIndex < centers.length; xIndex += 1) {
    for (let yIndex = 0; yIndex < centers.length; yIndex += 1) {
      const inTopLeftFinder = xIndex === 0 && yIndex === 0;
      const inTopRightFinder = xIndex === last && yIndex === 0;
      const inBottomLeftFinder = xIndex === 0 && yIndex === last;
      if (!inTopLeftFinder && !inTopRightFinder && !inBottomLeftFinder) {
        drawAlignmentPattern(modules, functions, centers[xIndex], centers[yIndex]);
      }
    }
  }

  for (let index = 0; index < size; index += 1) {
    if (!functions[6][index]) {
      setFunctionModule(modules, functions, index, 6, index % 2 === 0);
    }
    if (!functions[index][6]) {
      setFunctionModule(modules, functions, 6, index, index % 2 === 0);
    }
  }

  drawFormatBits(modules, functions, 0); // Reserves the format areas; the chosen mask rewrites them.
  drawVersionBits(modules, functions, version);
  return { modules, functions };
}

function drawCodewords(modules: MutableMatrix, functions: FunctionMatrix, codewords: readonly number[]): void {
  const size = modules.length;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let column = 0; column < 2; column += 1) {
        const x = right - column;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (!functions[y][x] && bitIndex < codewords.length * 8) {
          modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
      }
    }
  }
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
    default: throw new RangeError(`QR mask must be 0..7 (got ${mask})`);
  }
}

function finderPenaltyCountPatterns(runHistory: readonly number[]): number {
  const n = runHistory[1];
  const core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 && runHistory[4] === n && runHistory[5] === n;
  return (
    (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 1 : 0) +
    (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 1 : 0)
  );
}

function finderPenaltyAddHistory(currentRunLength: number, runHistory: number[], size: number): void {
  if (runHistory[0] === 0) {
    currentRunLength += size; // The light border before the first run.
  }
  runHistory.pop();
  runHistory.unshift(currentRunLength);
}

function finderPenaltyTerminateAndCount(
  currentRunColor: boolean,
  currentRunLength: number,
  runHistory: number[],
  size: number,
): number {
  if (currentRunColor) {
    finderPenaltyAddHistory(currentRunLength, runHistory, size);
    currentRunLength = 0;
  }
  currentRunLength += size; // The light border after the final run.
  finderPenaltyAddHistory(currentRunLength, runHistory, size);
  return finderPenaltyCountPatterns(runHistory);
}

function penaltyScore(matrix: readonly (readonly boolean[])[]): number {
  const size = matrix.length;
  let penalty = 0;

  const addLinePenalties = (line: readonly boolean[]): void => {
    let runColor = false;
    let runLength = 0;
    const runHistory = [0, 0, 0, 0, 0, 0, 0];
    for (let index = 0; index < size; index += 1) {
      if (line[index] === runColor) {
        runLength += 1;
        if (runLength === 5) {
          penalty += 3;
        } else if (runLength > 5) {
          penalty += 1;
        }
      } else {
        finderPenaltyAddHistory(runLength, runHistory, size);
        if (!runColor) {
          penalty += finderPenaltyCountPatterns(runHistory) * 40;
        }
        runColor = line[index];
        runLength = 1;
      }
    }
    penalty += finderPenaltyTerminateAndCount(runColor, runLength, runHistory, size) * 40;
  };

  for (let y = 0; y < size; y += 1) {
    addLinePenalties(matrix[y]);
  }
  for (let x = 0; x < size; x += 1) {
    addLinePenalties(Array.from({ length: size }, (_, y) => matrix[y][x]));
  }

  for (let y = 0; y + 1 < size; y += 1) {
    for (let x = 0; x + 1 < size; x += 1) {
      const color = matrix[y][x];
      if (matrix[y][x + 1] === color && matrix[y + 1][x] === color && matrix[y + 1][x + 1] === color) {
        penalty += 3;
      }
    }
  }

  const dark = matrix.flat().filter(Boolean).length;
  const total = size * size;
  const deviation = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  penalty += deviation * 10;
  return penalty;
}


/**
 * Encodes `text` as a square module matrix. Rows are strings of `"0"` (light) and `"1"` (dark),
 * with no quiet zone. Throws `RangeError` when the UTF-8 input is longer than 213 bytes.
 */
export function encodeQrMatrix(text: string): readonly string[] {
  const inputLength = Buffer.byteLength(text, "utf8");
  const version = chooseVersion(inputLength);
  const data = encodeDataCodewords(text, version);
  const codewords = addErrorCorrectionAndInterleave(data, version);
  const { modules: unmasked, functions } = drawFunctionPatterns(version);
  drawCodewords(unmasked, functions, codewords);

  let best: MutableMatrix | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = unmasked.map((row) => [...row]);
    for (let y = 0; y < candidate.length; y += 1) {
      for (let x = 0; x < candidate.length; x += 1) {
        if (!functions[y][x] && maskApplies(mask, x, y)) {
          candidate[y][x] = !candidate[y][x];
        }
      }
    }
    drawFormatBits(candidate, functions.map((row) => [...row]), mask);
    const penalty = penaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = candidate;
    }
  }
  if (!best) {
    throw new Error("QR mask selection produced no candidate");
  }
  return Object.freeze(best.map((row) => row.map((dark) => (dark ? "1" : "0")).join("")));
}

function xmlAttribute(value: string): string {
  return value.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character] ?? character);
}

/**
 * Renders a module matrix as a self-contained inline SVG. The white rectangle is deliberate: it
 * preserves the scan contrast when the surrounding page is in a dark theme. The quiet zone defaults
 * to the ISO four modules; the matrix itself still excludes it.
 */
export function qrMatrixToSvg(
  modules: readonly string[],
  options: { readonly quietZone?: number; readonly label?: string } = {},
): string {
  const size = modules.length;
  const quietZone = options.quietZone ?? 4;
  if (size === 0 || !Number.isInteger(quietZone) || quietZone < 0 || modules.some((row) => row.length !== size || !/^[01]+$/.test(row))) {
    throw new TypeError("QR modules must be a square array of '0'/'1' strings");
  }
  const label = xmlAttribute(options.label ?? "QR code");
  const total = size + quietZone * 2;
  const path: string[] = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y][x] === "1") {
        path.push(`M${x + quietZone},${y + quietZone}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}" viewBox="0 0 ${total} ${total}" width="192" height="192" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path fill="#000" d="${path.join("")}"/></svg>`;
}
