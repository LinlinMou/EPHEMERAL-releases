#!/usr/bin/env node
/**
 * 生成未读状态的原生图标资产（零外部依赖，只用 Node.js 内置模块）。
 *
 * 输出：
 *   assets/tray-unread.png     32×32 托盘红点图标：在 tray.png 右上角叠加红点 + 白色描边
 *   assets/overlay-unread.png  32×32 任务栏 overlay：透明底红点 + 白色描边
 *
 * 用法：
 *   node scripts/make-unread-icons.mjs          重新生成
 *   node scripts/make-unread-icons.mjs --check  只校验已提交资产（比较像素，不写文件）
 *
 * 打包时 assets/ 会整体进入 extraResources（见 package.json），新资产无需改构建配置。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = resolve(HERE, '..', 'assets');
const CHECK = process.argv.includes('--check');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const RED = [229, 72, 77];
const WHITE = [255, 255, 255];
const TRAY_SIZE = 32;
const OVERLAY_SIZE = 32;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) {
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, pixels) {
  if (pixels.length !== width * height * 4) throw new Error('像素长度与尺寸不匹配');
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePng(buffer) {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('不是 PNG 文件');
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) throw new Error('PNG 数据被截断');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (!width || !height) throw new Error('PNG 缺少 IHDR');
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`不支持的 PNG 格式（bit=${bitDepth}, color=${colorType}, interlace=${interlace}）`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('PNG 像素数据不完整');

  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const row = Buffer.from(raw.subarray(cursor, cursor + stride));
    cursor += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let predictor;
      if (filter === 0) predictor = 0;
      else if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const distanceLeft = Math.abs(estimate - left);
        const distanceUp = Math.abs(estimate - up);
        const distanceUpLeft = Math.abs(estimate - upLeft);
        predictor = distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft
          ? left
          : (distanceUp <= distanceUpLeft ? up : upLeft);
      } else {
        throw new Error(`未知 PNG 过滤类型：${filter}`);
      }
      row[x] = (row[x] + predictor) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      pixels[target] = row[source];
      pixels[target + 1] = row[source + 1];
      pixels[target + 2] = row[source + 2];
      pixels[target + 3] = channels === 4 ? row[source + 3] : 255;
    }
    previous = row;
  }
  return { width, height, pixels };
}

function blendPixel(pixels, width, x, y, color, alpha) {
  const index = (y * width + x) * 4;
  const destinationAlpha = pixels[index + 3] / 255;
  const outputAlpha = alpha + destinationAlpha * (1 - alpha);
  if (outputAlpha <= 0) return;
  for (let channel = 0; channel < 3; channel += 1) {
    const source = color[channel] * alpha;
    const destination = pixels[index + channel] * destinationAlpha * (1 - alpha);
    pixels[index + channel] = Math.round((source + destination) / outputAlpha);
  }
  pixels[index + 3] = Math.round(outputAlpha * 255);
}

/**
 * 画一个「红点 + 白色描边」的圆，4×4 超采样抗锯齿。
 * 白色描边在深浅任务栏背景、绿色托盘图标上都能保持可见。
 */
function drawBadge(pixels, width, height, {
  cx,
  cy,
  redRadius,
  ringRadius,
  red = RED,
  white = WHITE,
  samples = 4,
}) {
  const totalSamples = samples * samples;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let redHits = 0;
      let whiteHits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          const distance = Math.hypot(px - cx, py - cy);
          if (distance <= redRadius) redHits += 1;
          else if (distance <= ringRadius) whiteHits += 1;
        }
      }
      const hits = redHits + whiteHits;
      if (hits === 0) continue;
      const color = [0, 1, 2].map((channel) => (
        (red[channel] * redHits + white[channel] * whiteHits) / hits
      ));
      blendPixel(pixels, width, x, y, color, hits / totalSamples);
    }
  }
}

function readPng(name) {
  return decodePng(readFileSync(join(ASSETS, name)));
}

function samePixels(actual, expected) {
  return actual.width === expected.width
    && actual.height === expected.height
    && actual.pixels.equals(expected.pixels);
}

function buildTrayUnread() {
  const base = readPng('tray.png');
  if (base.width !== TRAY_SIZE || base.height !== TRAY_SIZE) {
    throw new Error(`tray.png 必须是 ${TRAY_SIZE}×${TRAY_SIZE}，实际 ${base.width}×${base.height}`);
  }
  const pixels = Buffer.from(base.pixels);
  drawBadge(pixels, base.width, base.height, {
    cx: 23.5,
    cy: 8.5,
    redRadius: 5.4,
    ringRadius: 7.6,
  });
  return { width: base.width, height: base.height, pixels, png: encodePng(base.width, base.height, pixels) };
}

function buildOverlayUnread() {
  const pixels = Buffer.alloc(OVERLAY_SIZE * OVERLAY_SIZE * 4, 0);
  drawBadge(pixels, OVERLAY_SIZE, OVERLAY_SIZE, {
    cx: OVERLAY_SIZE / 2,
    cy: OVERLAY_SIZE / 2,
    redRadius: 10.4,
    ringRadius: 13.2,
  });
  return {
    width: OVERLAY_SIZE,
    height: OVERLAY_SIZE,
    pixels,
    png: encodePng(OVERLAY_SIZE, OVERLAY_SIZE, pixels),
  };
}

const outputs = [
  { name: 'tray-unread.png', ...buildTrayUnread() },
  { name: 'overlay-unread.png', ...buildOverlayUnread() },
];

let failed = false;
for (const output of outputs) {
  const target = join(ASSETS, output.name);
  if (CHECK) {
    try {
      const existing = readPng(output.name);
      if (!samePixels(existing, output)) {
        console.error(`[icons] ${output.name} 与生成结果不一致，请运行 node scripts/make-unread-icons.mjs 重新生成`);
        failed = true;
        continue;
      }
      console.log(`[icons] ${output.name} OK（${output.width}×${output.height}，像素一致）`);
    } catch (err) {
      console.error(`[icons] ${output.name} 校验失败：${err && err.message ? err.message : err}`);
      failed = true;
    }
    continue;
  }
  writeFileSync(target, output.png);
  const hash = createHash('sha256').update(output.png).digest('hex');
  console.log(`[icons] 写入 ${output.name}（${output.width}×${output.height}，${output.png.length} B，sha256=${hash}）`);
}

if (failed) process.exitCode = 1;
