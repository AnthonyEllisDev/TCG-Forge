/**
 * QR codes, drawn from a card's own words.
 *
 * A link to a rules video, a playtest form or a card's page in an online
 * database is printed as a QR code so a phone can follow it. The code is
 * worked out here from the text, with nothing fetched and nothing added: byte
 * mode (the words as UTF-8, which every phone reader takes), versions 1 to 40,
 * the four error correction levels, and the mask the standard's penalty rules
 * pick. Nothing in this module knows about layers or cards; `core/qrLayer.js`
 * draws the result in place of a text layer's words.
 */

/** The error correction levels, weakest first, and how much each restores. */
export const QR_LEVELS = ['L', 'M', 'Q', 'H'];

/* The standard's tables, by level and version (index 0 is version 1). */
const EC_PER_BLOCK = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
const BLOCKS = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};
/** The two bits each level writes into the format information. */
const LEVEL_BITS = { L: 1, M: 0, Q: 3, H: 2 };

/** A level as saved or chosen, or `undefined` when the layer is not a code. */
export function cleanLevel(raw) {
  return QR_LEVELS.includes(raw) ? raw : undefined;
}

/* --------------------------------------------------------------- sizes -- */

function sideOf(version) {
  return version * 4 + 17;
}

/** Modules left for data and error correction once every pattern is placed. */
function rawModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(version, level) {
  const i = version - 1;
  return Math.floor(rawModules(version) / 8) - EC_PER_BLOCK[level][i] * BLOCKS[level][i];
}

/** The most bytes of text one level can hold at its biggest version. */
export function qrCapacity(level) {
  // Mode (4 bits) and a 16-bit count come before the bytes at version 10 up.
  return Math.floor((dataCodewords(40, level) * 8 - 20) / 8);
}

/* ------------------------------------------------- Reed–Solomon (GF 256) -- */

function multiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function divisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = multiply(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = multiply(root, 0x02);
  }
  return result;
}

function remainder(data, div) {
  const result = div.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    div.forEach((coef, i) => { result[i] ^= multiply(coef, factor); });
  }
  return result;
}

/* ------------------------------------------------------------- encoding -- */

/** The words as bytes, with mode, count, terminator and padding. */
function dataBits(bytes, version, level) {
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  const capacity = dataCodewords(version, level) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  return codewords;
}

/** Split into blocks, add each block's correction, and interleave. */
function withCorrection(data, version, level) {
  const i = version - 1;
  const count = BLOCKS[level][i];
  const ecLength = EC_PER_BLOCK[level][i];
  const raw = Math.floor(rawModules(version) / 8);
  const shortBlocks = count - (raw % count);
  const shortLength = Math.floor(raw / count);
  const div = divisor(ecLength);
  const blocks = [];
  for (let b = 0, k = 0; b < count; b += 1) {
    const length = shortLength - ecLength + (b < shortBlocks ? 0 : 1);
    const part = data.slice(k, k + length);
    k += length;
    const block = part.concat(remainder(part, div));
    // Short blocks get a gap so every block lines up column by column.
    if (b < shortBlocks) block.splice(length, 0, null);
    blocks.push(block);
  }
  const result = [];
  for (let col = 0; col < blocks[0].length; col += 1) {
    for (const block of blocks) if (block[col] !== null) result.push(block[col]);
  }
  return result;
}

/* --------------------------------------------------------------- matrix -- */

function alignmentPositions(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let pos = sideOf(version) - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

/** `value` followed by its BCH check bits (format and version information). */
function bchBits(value, poly, polyDegree) {
  let rem = value;
  for (let i = 0; i < polyDegree; i += 1) rem = (rem << 1) ^ ((rem >>> (polyDegree - 1)) * poly);
  return (value << polyDegree) | (rem & ((1 << polyDegree) - 1));
}

class Matrix {
  constructor(version) {
    this.version = version;
    this.size = sideOf(version);
    this.dark = new Uint8Array(this.size * this.size);
    this.fixed = new Uint8Array(this.size * this.size);
  }

  set(x, y, dark, fixed = true) {
    const i = y * this.size + x;
    this.dark[i] = dark ? 1 : 0;
    if (fixed) this.fixed[i] = 1;
  }

  drawPatterns() {
    const { size } = this;
    for (let i = 0; i < size; i += 1) {
      this.set(6, i, i % 2 === 0);
      this.set(i, 6, i % 2 === 0);
    }
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const x = cx + dx;
          const y = cy + dy;
          if (x < 0 || y < 0 || x >= size || y >= size) continue;
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          this.set(x, y, d !== 2 && d !== 4);
        }
      }
    }
    const align = alignmentPositions(this.version);
    const last = align.length - 1;
    align.forEach((ay, row) => {
      align.forEach((ax, col) => {
        // The three corners hold finder patterns already.
        if ((row === 0 && col === 0) || (row === 0 && col === last) || (row === last && col === 0)) return;
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) this.set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      });
    });
    this.drawFormat('L', 0);
    if (this.version >= 7) {
      const bits = bchBits(this.version, 0x1f25, 12);
      for (let i = 0; i < 18; i += 1) {
        const dark = ((bits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        this.set(a, b, dark);
        this.set(b, a, dark);
      }
    }
  }

  drawFormat(level, mask) {
    const { size } = this;
    const bits = bchBits((LEVEL_BITS[level] << 3) | mask, 0x537, 10) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i += 1) this.set(8, i, bit(i));
    this.set(8, 7, bit(6));
    this.set(8, 8, bit(7));
    this.set(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) this.set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) this.set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) this.set(8, size - 15 + i, bit(i));
    this.set(8, size - 8, true);
  }

  drawData(codewords) {
    const { size } = this;
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (this.fixed[y * size + x]) continue;
          if (i < codewords.length * 8) {
            this.dark[y * size + x] = (codewords[i >>> 3] >>> (7 - (i & 7))) & 1;
            i += 1;
          }
        }
      }
    }
  }

  applyMask(mask) {
    const { size } = this;
    const rules = [
      (x, y) => (x + y) % 2 === 0,
      (x, y) => y % 2 === 0,
      (x) => x % 3 === 0,
      (x, y) => (x + y) % 3 === 0,
      (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
      (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
      (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
      (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
    ];
    const rule = rules[mask];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const i = y * size + x;
        if (!this.fixed[i] && rule(x, y)) this.dark[i] ^= 1;
      }
    }
  }

  /** The standard's penalty: lower is easier for a reader to lock on to. */
  penalty() {
    const { size, dark } = this;
    const at = (x, y) => dark[y * size + x];
    let score = 0;
    const lines = (get) => {
      for (let a = 0; a < size; a += 1) {
        let run = 1;
        // A finder-like 1:1:3:1:1 run with four light modules on either side.
        const line = [];
        for (let b = 0; b < size; b += 1) line.push(get(a, b));
        for (let b = 1; b <= size; b += 1) {
          if (b < size && line[b] === line[b - 1]) {
            run += 1;
          } else {
            if (run >= 5) score += run - 2;
            run = 1;
          }
        }
        for (let b = 0; b + 11 <= size + 8; b += 1) {
          const m = (k) => (k < 0 || k >= size ? 0 : line[k]);
          const core = m(b) && !m(b + 1) && m(b + 2) && m(b + 3) && m(b + 4) && !m(b + 5) && m(b + 6);
          if (!core) continue;
          const before = !m(b - 1) && !m(b - 2) && !m(b - 3) && !m(b - 4);
          const after = !m(b + 7) && !m(b + 8) && !m(b + 9) && !m(b + 10);
          if (before) score += 40;
          if (after) score += 40;
        }
      }
    };
    lines((a, b) => at(b, a));
    lines((a, b) => at(a, b));
    for (let y = 0; y + 1 < size; y += 1) {
      for (let x = 0; x + 1 < size; x += 1) {
        const c = at(x, y);
        if (c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) score += 3;
      }
    }
    const total = dark.reduce((sum, v) => sum + v, 0);
    const k = Math.ceil(Math.abs(total * 20 - size * size * 10) / (size * size)) - 1;
    score += k * 10;
    return score;
  }
}

/**
 * The code for `text` at error correction `level`: `{version, size, mask,
 * modules}`, where `modules[y * size + x]` is 1 for a dark module. The
 * smallest version that holds the words is used; `mask` (0–7) forces a mask,
 * otherwise the one with the lowest penalty is chosen. Throws when the words
 * are longer than a code can hold.
 */
export function encodeQR(text, level = 'M', { mask = null } = {}) {
  const ecc = cleanLevel(level) || 'M';
  const bytes = [...new TextEncoder().encode(String(text ?? ''))];
  let version = 1;
  for (; version <= 40; version += 1) {
    const header = 4 + (version < 10 ? 8 : 16);
    if (header + bytes.length * 8 <= dataCodewords(version, ecc) * 8) break;
  }
  if (version > 40) {
    throw new Error(`${bytes.length} bytes is more than a QR code holds at level ${ecc} (${qrCapacity(ecc)})`);
  }
  const codewords = withCorrection(dataBits(bytes, version, ecc), version, ecc);
  const base = new Matrix(version);
  base.drawPatterns();
  base.drawData(codewords);

  const build = (m) => {
    const matrix = new Matrix(version);
    matrix.dark.set(base.dark);
    matrix.fixed.set(base.fixed);
    matrix.applyMask(m);
    matrix.drawFormat(ecc, m);
    return matrix;
  };
  let best = null;
  let bestMask = 0;
  if (Number.isInteger(mask) && mask >= 0 && mask <= 7) {
    best = build(mask);
    bestMask = mask;
  } else {
    let bestScore = Infinity;
    for (let m = 0; m < 8; m += 1) {
      const matrix = build(m);
      const score = matrix.penalty();
      if (score < bestScore) {
        bestScore = score;
        best = matrix;
        bestMask = m;
      }
    }
  }
  return { version, size: best.size, mask: bestMask, modules: best.dark };
}
