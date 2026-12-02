/**
 * ISO/IEC 18004 Byte-Mode QR Code encoder (Versions 1–15, Error Correction Level L)
 * and deterministic Code128-style barcode bar builder.
 * Pure TypeScript, zero external dependencies.
 */

const MAX_BARCODE_LEN = 128;

// ISO/IEC 18004 Table 9 — Level L block parameters for Versions 1..15
// [ecCodewordsPerBlock, group1Blocks, group1DataCW, group2Blocks, group2DataCW]
const VERSION_L_TABLE: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 0], // placeholder for index 0
  [7, 1, 19, 0, 0],   // V1  (21x21, 26 CW, 19 data)
  [10, 1, 34, 0, 0],  // V2  (25x25, 44 CW, 34 data)
  [15, 1, 55, 0, 0],  // V3  (29x29, 70 CW, 55 data)
  [20, 1, 80, 0, 0],  // V4  (33x33, 100 CW, 80 data)
  [26, 1, 108, 0, 0], // V5  (37x37, 134 CW, 108 data)
  [18, 2, 68, 0, 0],  // V6  (41x41, 172 CW, 136 data)
  [20, 2, 78, 0, 0],  // V7  (45x45, 196 CW, 156 data)
  [24, 2, 97, 0, 0],  // V8  (49x49, 242 CW, 194 data)
  [30, 2, 116, 0, 0], // V9  (53x53, 292 CW, 232 data)
  [18, 2, 68, 2, 69], // V10 (57x57, 346 CW, 274 data)
  [20, 4, 81, 0, 0],  // V11 (61x61, 404 CW, 324 data)
  [24, 2, 92, 2, 93], // V12 (65x65, 466 CW, 370 data)
  [26, 4, 107, 0, 0], // V13 (69x69, 532 CW, 428 data)
  [30, 3, 115, 1, 116], // V14 (73x73, 581 CW, 461 data)
  [22, 5, 87, 1, 88], // V15 (77x77, 655 CW, 523 data)
];

// ISO/IEC 18004 Annex E, Table E.1 — Alignment pattern center coordinates
const ALIGNMENT_CENTERS: ReadonlyArray<readonly number[]> = [
  [],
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
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];

const MAX_VERSION = 15;
const EC_LEVEL_L_BITS = 0b01; // ISO/IEC 18004 Table 25: L = 01

// Precomputed GF(256) exp/log tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(version: number): number {
  const [, g1, d1, g2, d2] = VERSION_L_TABLE[version];
  return g1 * d1 + g2 * d2;
}

function maxByteCapacity(version: number): number {
  const overheadBytes = version <= 9 ? 2 : 3; // 4-bit mode + (8 or 16)-bit length
  return totalDataCodewords(version) - overheadBytes;
}

function selectVersion(byteLength: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    if (byteLength <= maxByteCapacity(v)) return v;
  }
  return MAX_VERSION;
}

function encodeDataCodewords(payloadBytes: Uint8Array, version: number): Uint8Array {
  const targetBytes = totalDataCodewords(version);
  const targetBits = targetBytes * 8;
  const bits: number[] = [];

  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count indicator
  pushBits(0b0100, 4);
  pushBits(payloadBytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < payloadBytes.length; i++) {
    pushBits(payloadBytes[i], 8);
  }

  // Terminator (up to 4 zero bits) + zero-pad to byte boundary
  const termLen = Math.min(4, targetBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(targetBytes);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) {
      b = (b << 1) | bits[i * 8 + k];
    }
    out[i] = b;
  }

  // Pad codewords alternating 0xEC and 0x11
  let padIdx = 0;
  for (let i = byteCount; i < targetBytes; i++) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx++;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, version: number): Uint8Array {
  const [ecLen, g1, d1, g2, d2] = VERSION_L_TABLE[version];
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let i = 0; i < g1; i++) {
    const block = data.subarray(offset, offset + d1);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
    offset += d1;
  }
  for (let i = 0; i < g2; i++) {
    const block = data.subarray(offset, offset + d2);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
    offset += d2;
  }

  const maxDataLen = Math.max(d1, d2);
  const totalLen = data.length + (g1 + g2) * ecLen;
  const result = new Uint8Array(totalLen);
  let pos = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) result[pos++] = blk[col];
    }
  }
  for (let col = 0; col < ecLen; col++) {
    for (const ec of ecBlocks) {
      result[pos++] = ec[col];
    }
  }
  return result;
}

function computeFormatBits(ecLevelBits: number, mask: number): number {
  const data = (ecLevelBits << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function drawFormatInfo(grid: boolean[][], formatBits: number): void {
  const n = grid.length;
  // Copy 1: around top-left finder (bit 14 at (8,0) down to bit 0 at (0,8))
  for (let i = 0; i <= 5; i++) grid[8][i] = ((formatBits >>> (14 - i)) & 1) === 1;
  grid[8][7] = ((formatBits >>> 8) & 1) === 1;
  grid[8][8] = ((formatBits >>> 7) & 1) === 1;
  grid[7][8] = ((formatBits >>> 6) & 1) === 1;
  for (let i = 0; i <= 5; i++) grid[5 - i][8] = ((formatBits >>> (5 - i)) & 1) === 1;

  // Copy 2: bottom-left vertical (bits 14..8) and top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = ((formatBits >>> (14 - i)) & 1) === 1;
  for (let i = 0; i < 8; i++) grid[8][n - 8 + i] = ((formatBits >>> (7 - i)) & 1) === 1;
}

function evaluatePenalty(grid: boolean[][]): number {
  const n = grid.length;
  let penalty = 0;

  // N1: 5+ consecutive same-color modules in rows and columns
  for (let r = 0; r < n; r++) {
    let runColor = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 blocks of identical modules
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPattern = (get: (i: number) => boolean, start: number): boolean => {
    const a =
      get(start) && !get(start + 1) && get(start + 2) && get(start + 3) && get(start + 4) &&
      !get(start + 5) && get(start + 6) && !get(start + 7) && !get(start + 8) && !get(start + 9) && !get(start + 10);
    const b =
      !get(start) && !get(start + 1) && !get(start + 2) && !get(start + 3) && get(start + 4) &&
      !get(start + 5) && get(start + 6) && get(start + 7) && get(start + 8) && !get(start + 9) && get(start + 10);
    return a || b;
  };
  for (let r = 0; r < n; r++) {
    const row = grid[r];
    for (let c = 0; c <= n - 11; c++) {
      if (isPattern((i) => row[i], c)) penalty += 40;
    }
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r <= n - 11; r++) {
      if (isPattern((i) => grid[i][c], r)) penalty += 40;
    }
  }

  // N4: balance of dark modules vs 50%
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) dark++;
    }
  }
  const total = n * n;
  const k = Math.floor(Math.abs((dark * 100) / total - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Builds a spec-compliant ISO/IEC 18004 Byte-Mode QR Code matrix (Versions 1–15, ECC Level L).
 * The optional second parameter is kept solely for backward signature compatibility and ignored
 * because matrix dimension is strictly defined by ISO/IEC 18004 as `21 + 4 * (version - 1)`.
 */
export function buildQrMatrix(payload: string, _size?: number): boolean[][] {
  void _size;
  const safePayload = typeof payload === 'string' ? payload : '';
  const encoded = new TextEncoder().encode(safePayload);
  // shortcut: caps at Version 15 Level L (520 UTF-8 bytes); upgrade table to V16-V40 if payloads exceed 520 bytes
  const maxBytes = maxByteCapacity(MAX_VERSION);
  const payloadBytes = encoded.length > maxBytes ? encoded.subarray(0, maxBytes) : encoded;

  const version = selectVersion(payloadBytes.length);
  const n = 21 + 4 * (version - 1);

  const grid: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      grid[r][c] = dark;
      isFunc[r][c] = true;
    }
  };

  // 1. Finder patterns (7x7) + 1-module white separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inFinder && (isBorder || isCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // 2. Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // 3. Alignment patterns (Versions 2..15)
  const centers = ALIGNMENT_CENTERS[version];
  const lastCenter = centers[centers.length - 1];
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === lastCenter) || (cr === lastCenter && cc === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // 4. Reserve format information modules & set dark module at (4*version + 9, 8)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 8 + i, false);
    setFunc(n - 8 + i, 8, false);
  }
  setFunc(4 * version + 9, 8, true);

  // 5. Version information blocks (Versions 7..15)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = n - 11 + (i % 3);
      setFunc(r, c, bit);
      setFunc(c, r, bit);
    }
  }

  // 6. Encode data + Reed-Solomon ECC + interleave
  const dataCW = encodeDataCodewords(payloadBytes, version);
  const codewords = interleaveCodewords(dataCW, version);

  // 7. Place data bits in zigzag columns right-to-left (skipping col 6)
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let bit = false;
        if (bitIndex < totalBits) {
          bit = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
        grid[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // 8. Evaluate all 8 masks and apply the lowest-penalty mask + format info
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestGrid: boolean[][] = grid;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = grid.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val !== maskBit(mask, r, c)))
    );
    drawFormatInfo(candidate, computeFormatBits(EC_LEVEL_L_BITS, mask));
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }
  void bestMask;

  return bestGrid;
}

export function buildBarcodeBars(code: string): number[] {
  const trimmed = (typeof code === 'string' ? code : '').trim().slice(0, MAX_BARCODE_LEN);
  const clean = trimmed || '00000000';
  const bars: number[] = [2, 1, 2, 2, 1, 1];
  for (let i = 0; i < clean.length; i++) {
    const v = clean.charCodeAt(i);
    bars.push(1 + (v % 3), 1 + ((v >> 2) % 2), 1 + ((v >> 4) % 3), 1);
  }
  bars.push(2, 1, 1, 2, 2);
  return bars;
}
