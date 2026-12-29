/**
 * A small QR code encoder for TV pairing's screen (tv-pairing-screen.ts): the approval page's address with the code, as
 * one symbol a phone camera opens. Written here rather than taken from a library: it needs only what that text needs
 * (byte mode, error correction level M, the smallest version that holds it), it ships in the add-on with no licence
 * notice of anyone else's, and the repository keeps no runtime dependency. It follows ISO/IEC 18004 (Model 2): the data
 * bits, Reed-Solomon error correction over GF(256) split into the standard blocks and interleaved, the function
 * patterns, the codewords laid out in the zigzag, and the mask of the eight with the lowest penalty. Tests decode what
 * it makes with an independent decoder (jsQR) for every version and mask it can choose.
 *
 * It returns the modules only: drawing them is the screen's.
 */

/** A symbol: `size` by `size` modules, `dark[y][x]` true for a dark one. The quiet zone is not included. */
export interface QrSymbol {
  version: number;
  size: number;
  mask: number;
  dark: boolean[][];
}

/** The modules of the quiet zone on each side, as the standard asks. */
export const QUIET_ZONE = 4;
/** The largest version made: 40 holds 2331 bytes at level M. */
const MOST_VERSION = 40;

/** Error correction codewords per block at level M, by version (index 0 unused). */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
/** Error correction blocks at level M, by version (index 0 unused). */
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
/** Level M's two bits in the format information. */
const LEVEL_M_BITS = 0;

/**
 * `text` (as UTF-8) as a QR code at error correction level M, in the smallest version that holds it; undefined if none
 * does. `mask` forces one of the eight masks (for tests); otherwise the one with the lowest penalty is used.
 */
export function encodeQr(text: string, mask?: number): QrSymbol | undefined {
  const bytes = utf8(text);
  let version = 1;
  for (; version <= MOST_VERSION; version += 1) {
    if (4 + (version < 10 ? 8 : 16) + bytes.length * 8 <= dataCodewords(version) * 8) break;
  }
  if (version > MOST_VERSION) return undefined;
  const codewords = withErrorCorrection(dataBits(bytes, version), version);
  const size = version * 4 + 17;
  const dark = grid(size);
  const fixed = grid(size);
  drawFunctionPatterns(dark, fixed, version);
  drawCodewords(dark, fixed, codewords);
  let chosen = typeof mask === 'number' && mask >= 0 && mask <= 7 ? mask : -1;
  if (chosen < 0) {
    let lowest = Infinity;
    for (let candidate = 0; candidate < 8; candidate += 1) {
      applyMask(dark, fixed, candidate);
      drawFormat(dark, fixed, candidate);
      const score = penalty(dark);
      if (score < lowest) {
        lowest = score;
        chosen = candidate;
      }
      applyMask(dark, fixed, candidate);
    }
  }
  applyMask(dark, fixed, chosen);
  drawFormat(dark, fixed, chosen);
  return { version, size, mask: chosen, dark };
}

function utf8(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return bytes;
}

function grid(size: number): boolean[][] {
  const rows: boolean[][] = [];
  for (let y = 0; y < size; y += 1) {
    const row: boolean[] = [];
    for (let x = 0; x < size; x += 1) row.push(false);
    rows.push(row);
  }
  return rows;
}

/** The modules of `version` that carry data and error correction, once the function patterns are taken out. */
function rawDataModules(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    modules -= (25 * align - 10) * align - 55;
    if (version >= 7) modules -= 36;
  }
  return modules;
}

function dataCodewords(version: number): number {
  return Math.floor(rawDataModules(version) / 8) - (ECC_PER_BLOCK[version] as number) * (BLOCKS[version] as number);
}

/** Byte mode: its indicator, the count, the bytes, the terminator and the padding, as codewords. */
function dataBits(bytes: number[], version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] as number);
    codewords.push(byte);
  }
  return codewords;
}

/** Multiplication in GF(256) with the QR code's polynomial, x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** The generator polynomial of `degree` error correction codewords, highest power first, its leading 1 left out. */
function divisor(degree: number): number[] {
  const result: number[] = [];
  for (let i = 0; i < degree - 1; i += 1) result.push(0);
  result.push(1);
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = multiply(result[j] as number, root);
      if (j + 1 < result.length) result[j] = (result[j] as number) ^ (result[j + 1] as number);
    }
    root = multiply(root, 2);
  }
  return result;
}

function remainder(data: number[], generator: number[]): number[] {
  const result = generator.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() as number);
    result.push(0);
    for (let i = 0; i < generator.length; i += 1) result[i] = (result[i] as number) ^ multiply(generator[i] as number, factor);
  }
  return result;
}

/** The data split into the version's blocks, each with its error correction, interleaved as the standard lays them. */
function withErrorCorrection(data: number[], version: number): number[] {
  const blocks = BLOCKS[version] as number;
  const eccLength = ECC_PER_BLOCK[version] as number;
  const raw = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLength = Math.floor(raw / blocks);
  const generator = divisor(eccLength);
  const parts: number[][] = [];
  for (let i = 0, at = 0; i < blocks; i += 1) {
    const length = shortLength - eccLength + (i < shortBlocks ? 0 : 1);
    const block = data.slice(at, at + length);
    at += length;
    const ecc = remainder(block, generator);
    // A short block gets a placeholder where the long ones have their last data codeword, skipped below.
    if (i < shortBlocks) block.push(0);
    parts.push(block.concat(ecc));
  }
  const result: number[] = [];
  for (let i = 0; i < (parts[0] as number[]).length; i += 1) {
    for (let j = 0; j < parts.length; j += 1) {
      if (i !== shortLength - eccLength || j >= shortBlocks) result.push((parts[j] as number[])[i] as number);
    }
  }
  return result;
}

function setFixed(dark: boolean[][], fixed: boolean[][], x: number, y: number, on: boolean): void {
  (dark[y] as boolean[])[x] = on;
  (fixed[y] as boolean[])[x] = true;
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const positions = [6];
  for (let at = size - 7; positions.length < count; at -= step) positions.splice(1, 0, at);
  return positions;
}

function drawFunctionPatterns(dark: boolean[][], fixed: boolean[][], version: number): void {
  const size = dark.length;
  for (let i = 0; i < size; i += 1) {
    setFixed(dark, fixed, 6, i, i % 2 === 0);
    setFixed(dark, fixed, i, 6, i % 2 === 0);
  }
  // The three finder patterns, each with its light separator.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as Array<[number, number]>) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        setFixed(dark, fixed, x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const positions = alignmentPositions(version, size);
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      // Not where a finder pattern is.
      if ((i === 0 && j === 0) || (i === 0 && j === positions.length - 1) || (i === positions.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFixed(dark, fixed, (positions[i] as number) + dx, (positions[j] as number) + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // The format information's places (drawn for real once the mask is chosen), and the dark module.
  drawFormat(dark, fixed, 0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const on = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFixed(dark, fixed, a, b, on);
      setFixed(dark, fixed, b, a, on);
    }
  }
}

function drawFormat(dark: boolean[][], fixed: boolean[][], mask: number): void {
  const size = dark.length;
  const data = (LEVEL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) setFixed(dark, fixed, 8, i, bit(i));
  setFixed(dark, fixed, 8, 7, bit(6));
  setFixed(dark, fixed, 8, 8, bit(7));
  setFixed(dark, fixed, 7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) setFixed(dark, fixed, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i += 1) setFixed(dark, fixed, size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) setFixed(dark, fixed, 8, size - 15 + i, bit(i));
  setFixed(dark, fixed, 8, size - 8, true);
}

/** The codewords' bits in the zigzag: two columns at a time from the right, up then down, skipping the timing column. */
function drawCodewords(dark: boolean[][], fixed: boolean[][], codewords: number[]): void {
  const size = dark.length;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!(fixed[y] as boolean[])[x] && i < codewords.length * 8) {
          (dark[y] as boolean[])[x] = (((codewords[i >>> 3] as number) >>> (7 - (i & 7))) & 1) === 1;
          i += 1;
        }
      }
    }
  }
}

/** Flips every data module the mask selects (applied twice, it undoes itself). */
function applyMask(dark: boolean[][], fixed: boolean[][], mask: number): void {
  const size = dark.length;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if ((fixed[y] as boolean[])[x]) continue;
      let flip: boolean;
      switch (mask) {
        case 0: flip = (x + y) % 2 === 0; break;
        case 1: flip = y % 2 === 0; break;
        case 2: flip = x % 3 === 0; break;
        case 3: flip = (x + y) % 3 === 0; break;
        case 4: flip = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: flip = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: flip = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        default: flip = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
      }
      if (flip) (dark[y] as boolean[])[x] = !(dark[y] as boolean[])[x];
    }
  }
}

/** The standard's penalty for a masked symbol: long runs, 2x2 blocks, finder-like patterns, and dark/light balance. */
function penalty(dark: boolean[][]): number {
  const size = dark.length;
  const at = (x: number, y: number, rows: boolean) => (rows ? (dark[y] as boolean[])[x] : (dark[x] as boolean[])[y]) as boolean;
  const finder = [true, false, true, true, true, false, true];
  let score = 0;
  for (const rows of [true, false]) {
    for (let line = 0; line < size; line += 1) {
      let run = 1;
      for (let i = 1; i <= size; i += 1) {
        if (i < size && at(i, line, rows) === at(i - 1, line, rows)) {
          run += 1;
          continue;
        }
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
      // 1:1:3:1:1 with four light modules on either side (the edge counts as light).
      for (let i = -4; i < size; i += 1) {
        let matches = true;
        for (let k = 0; k < 7 && matches; k += 1) matches = i + k >= 0 && i + k < size && at(i + k, line, rows) === finder[k];
        if (!matches) continue;
        const light = (from: number) => {
          for (let k = from; k < from + 4; k += 1) if (k >= 0 && k < size && at(k, line, rows)) return false;
          return true;
        };
        if (light(i - 4) || light(i + 7)) score += 40;
      }
    }
  }
  let darkCount = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const on = (dark[y] as boolean[])[x] as boolean;
      if (on) darkCount += 1;
      if (x + 1 < size && y + 1 < size && on === (dark[y] as boolean[])[x + 1] && on === (dark[y + 1] as boolean[])[x] && on === (dark[y + 1] as boolean[])[x + 1]) score += 3;
    }
  }
  score += Math.floor(Math.abs((darkCount * 100) / (size * size) - 50) / 5) * 10;
  return score;
}
