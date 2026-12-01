#!/usr/bin/env node
/**
 * Generates images/icon.png — the marketplace / activity-bar icon.
 *
 *   node scripts/generate-icon.js
 *
 * Concept: two interlocking rings — one represents your local workspace, the
 * other the remote AI client, linked at the bridge. White marks on near-black,
 * drawn at 4x and box-downsampled for smooth (anti-aliased) edges.
 *
 * Pure Node — no canvas library, no network, fully deterministic.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_SIZE = 128;
const SS = 4; // supersample factor → anti-aliasing
const SIZE = OUT_SIZE * SS;

const BG = [11, 13, 16]; // #0B0D10 near-black
const WHITE = [255, 255, 255];

// --- raster (supersampled canvas) -------------------------------------------

const canvas = { size: SIZE, data: new Uint8ClampedArray(SIZE * SIZE * 4) };

function blendPixel(x, y, [r, g, b], alpha = 1) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  const a = alpha;
  canvas.data[i] = canvas.data[i] * (1 - a) + r * a;
  canvas.data[i + 1] = canvas.data[i + 1] * (1 - a) + g * a;
  canvas.data[i + 2] = canvas.data[i + 2] * (1 - a) + b * a;
  canvas.data[i + 3] = 255;
}

/** Rounded square background */
function fillRoundedRect(x0, y0, w, h, radius, color) {
  const r2 = radius * radius;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const dx = Math.max(x0 + radius - x, 0, x - (x0 + w - radius - 1));
      const dy = Math.max(y0 + radius - y, 0, y - (y0 + h - radius - 1));
      if (dx === 0 || dy === 0 || dx * dx + dy * dy <= r2) {
        blendPixel(x, y, color, 1);
      }
    }
  }
}

/** Filled annulus (ring) */
function fillAnnulus(cx, cy, rOuter, rInner, color) {
  const ro2 = rOuter * rOuter;
  const ri2 = rInner * rInner;
  for (let y = Math.floor(cy - rOuter); y <= Math.ceil(cy + rOuter); y++) {
    for (let x = Math.floor(cx - rOuter); x <= Math.ceil(cx + rOuter); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= ro2 && d2 >= ri2) blendPixel(x, y, color, 1);
    }
  }
}

/** Solid rectangle */
function fillRect(x0, y0, w, h, color) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      blendPixel(Math.floor(x), Math.floor(y), color, 1);
    }
  }
}

/** Filled annular sector (arc band). Angles in DEGREES; screen y grows down,
 *  so 180..360 is the upper half. */
function fillAnnulusArc(cx, cy, rOuter, rInner, startDeg, endDeg, color) {
  const ro2 = rOuter * rOuter;
  const ri2 = rInner * rInner;
  for (let y = Math.floor(cy - rOuter); y <= Math.ceil(cy + rOuter); y++) {
    for (let x = Math.floor(cx - rOuter); x <= Math.ceil(cx + rOuter); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > ro2 || d2 < ri2) continue;
      let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (deg < 0) deg += 360;
      if (deg >= startDeg && deg <= endDeg) blendPixel(x, y, color, 1);
    }
  }
}

/** Filled annulus (ring) */
function fillAnnulus(cx, cy, rOuter, rInner, color) {
  fillAnnulusArc(cx, cy, rOuter, rInner, 0, 360, color);
}

// --- compose ----------------------------------------------------------------
// Concept: a clean bridge — deck, two abutments, and an arch spanning them.
// (Scaled by SS; all coordinates are in 128px design space × SS.)

const S = (v) => v * SS;

// Near-black rounded-square background (app-icon style)
fillRoundedRect(0, 0, SIZE, SIZE, S(26), BG);

// Arch: a clean half-ring resting on the deck (the bridge span)
fillAnnulusArc(S(64), S(90), S(42), S(32), 180, 360, WHITE);

// Deck
fillRoundedRect(S(13), S(90), S(102), S(9), S(4), WHITE);

// --- downsample (box filter) → anti-aliased 128×128 -------------------------

const out = Buffer.alloc(OUT_SIZE * OUT_SIZE * 4);
for (let y = 0; y < OUT_SIZE; y++) {
  for (let x = 0; x < OUT_SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const i = ((y * SS + sy) * SIZE + (x * SS + sx)) * 4;
        r += canvas.data[i];
        g += canvas.data[i + 1];
        b += canvas.data[i + 2];
        a += canvas.data[i + 3];
      }
    }
    const n = SS * SS;
    const o = (y * OUT_SIZE + x) * 4;
    out[o] = Math.round(r / n);
    out[o + 1] = Math.round(g / n);
    out[o + 2] = Math.round(b / n);
    out[o + 3] = Math.round(a / n);
  }
}

// --- PNG encode -------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(rgba, size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const outPath = path.join(__dirname, '..', 'images', 'icon.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, encodePng(out, OUT_SIZE));
console.log(`Wrote ${outPath} (${fs.statSync(outPath).size} bytes, ${OUT_SIZE}x${OUT_SIZE}, ${SS}x supersampled)`);