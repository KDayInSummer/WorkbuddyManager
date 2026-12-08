// 生成应用图标：build/icon.png(256) 与多尺寸 build/icon.ico。
// 纯 Node 实现（zlib 手写 PNG，ICO 内嵌 PNG），不引入图像库。用法：node scripts/gen-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const SS = 4; // 每个尺寸的超采样倍数

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const lerp = (a, b, t) => a + (b - a) * t;

function segmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : clamp01(((px - x1) * dx + (py - y1) * dy) / lenSq);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 圆角方形的有向距离（内部为负），用于抗锯齿。 */
function squircleDistance(x, y, size, radius) {
  const half = size / 2;
  const dx = Math.abs(x - half) - (half - radius);
  const dy = Math.abs(y - half) - (half - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

// 设计坐标（0~1）：圆头对勾
const CHECK = [
  [0.265, 0.520, 0.435, 0.690],
  [0.435, 0.690, 0.755, 0.318]
];
const GRAD_TOP = [0x4a, 0x8b, 0xff];
const GRAD_BOTTOM = [0x5a, 0x55, 0xe8];

function renderIcon(size) {
  const W = size * SS;
  const radius = W * 0.225;
  const stroke = W * (size <= 24 ? 0.135 : 0.118); // 小尺寸略微加粗，小图才看得清
  const big = new Float32Array(W * W * 4);

  for (let y = 0; y < W; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const dist = squircleDistance(x + 0.5, y + 0.5, W, radius);
      const shape = clamp01(0.5 - dist);
      if (shape <= 0) continue;

      const t = y / W;
      let r = lerp(GRAD_TOP[0], GRAD_BOTTOM[0], t);
      let g = lerp(GRAD_TOP[1], GRAD_BOTTOM[1], t);
      let b = lerp(GRAD_TOP[2], GRAD_BOTTOM[2], t);

      // 左上柔光，做出一点体积感
      const gx = (x - W * 0.28) / (W * 0.75);
      const gy = (y - W * 0.05) / (W * 0.65);
      const glow = clamp01(1 - Math.hypot(gx, gy)) * 0.22;
      r = lerp(r, 255, glow);
      g = lerp(g, 255, glow);
      b = lerp(b, 255, glow);

      const d = Math.min(
        segmentDistance(x + 0.5, y + 0.5, CHECK[0][0] * W, CHECK[0][1] * W, CHECK[0][2] * W, CHECK[0][3] * W),
        segmentDistance(x + 0.5, y + 0.5, CHECK[1][0] * W, CHECK[1][1] * W, CHECK[1][2] * W, CHECK[1][3] * W)
      );
      const cover = clamp01(stroke / 2 - d + 0.5);
      if (cover > 0) {
        r = lerp(r, 255, cover);
        g = lerp(g, 255, cover);
        b = lerp(b, 255, cover);
      }

      const i = (y * W + x) * 4;
      big[i] = r;
      big[i + 1] = g;
      big[i + 2] = b;
      big[i + 3] = 255;
    }
  }

  // 下采样（按预乘 alpha 求平均，边缘才不会有白边/锯齿）
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const i = ((y * SS + sy) * W + (x * SS + sx)) * 4;
          const alpha = big[i + 3] / 255;
          r += big[i] * alpha;
          g += big[i + 1] * alpha;
          b += big[i + 2] * alpha;
          a += alpha;
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return out;
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + 16 * entries.length;
  entries.forEach((entry, index) => {
    const base = index * 16;
    dir[base] = entry.size >= 256 ? 0 : entry.size;
    dir[base + 1] = entry.size >= 256 ? 0 : entry.size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(entry.png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += entry.png.length;
  });

  return Buffer.concat([header, dir, ...entries.map((entry) => entry.png)]);
}

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build');
fs.mkdirSync(outDir, { recursive: true });

const entries = ICO_SIZES.map((size) => ({ size, png: encodePng(size, renderIcon(size)) }));
fs.writeFileSync(path.join(outDir, 'icon.png'), entries[entries.length - 1].png);
fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIco(entries));

console.log(`图标已生成：${outDir}（png 256 + ico ${ICO_SIZES.join('/')}）`);
