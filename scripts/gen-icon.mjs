// 生成应用图标（256x256 PNG）：圆角渐变底 + 白色对勾。
// 纯 Node 实现，避免为了一个图标引入图像库。用法：node scripts/gen-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SIZE = 256;
const SS = 2; // 超采样倍数，用于抗锯齿
const W = SIZE * SS;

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

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const lerp = (a, b, t) => a + (b - a) * t;

function roundedRectCoverage(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  const dx = x - cx;
  const dy = y - cy;
  return Math.hypot(dx, dy) <= radius ? 1 : 0;
}

function segmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const CHECK = [
  [70, 133, 111, 174],
  [111, 174, 188, 88]
];
const STROKE = 13;

const big = Buffer.alloc(W * W * 4);
for (let y = 0; y < W; y += 1) {
  for (let x = 0; x < W; x += 1) {
    const i = (y * W + x) * 4;
    const inset = 6 * SS;
    const inside = roundedRectCoverage(x, y, W - inset * 2, 52 * SS)
      && x >= inset && y >= inset;
    if (!inside) continue;

    const t = (x / W + y / W) / 2;
    let r = lerp(0x5b, 0x7b, t);
    let g = lerp(0x8c, 0x6b, t);
    let b = lerp(0xff, 0xff, t);

    const distance = Math.min(
      ...CHECK.map(([x1, y1, x2, y2]) => segmentDistance(x, y, x1 * SS, y1 * SS, x2 * SS, y2 * SS))
    );
    const strokeEdge = STROKE * SS;
    if (distance < strokeEdge) {
      const k = Math.min(1, (strokeEdge - distance) / (1.6 * SS));
      r = lerp(r, 255, k);
      g = lerp(g, 255, k);
      b = lerp(b, 255, k);
    }

    big[i] = Math.round(r);
    big[i + 1] = Math.round(g);
    big[i + 2] = Math.round(b);
    big[i + 3] = 255;
  }
}

// 下采样
const out = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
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
    const o = (y * SIZE + x) * 4;
    if (a > 0) {
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
    }
    out[o + 3] = Math.round((a / n) * 255);
  }
}

const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'icon.png');
fs.mkdirSync(path.dirname(target), { recursive: true });
const png = encodePng(SIZE, SIZE, out);
fs.writeFileSync(target, png);

// 同时产出 .ico（Windows 快捷方式/打包用）：ICO 头 + 目录项 + 内嵌 PNG（Vista 起支持）
const ico = Buffer.alloc(22);
ico.writeUInt16LE(0, 0);
ico.writeUInt16LE(1, 2);
ico.writeUInt16LE(1, 4);
ico[6] = 0;
ico[7] = 0;
ico[8] = 0;
ico[9] = 0;
ico.writeUInt16LE(1, 10);
ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);
fs.writeFileSync(path.join(path.dirname(target), 'icon.ico'), Buffer.concat([ico, png]));

console.log(`图标已生成：${target}`);
