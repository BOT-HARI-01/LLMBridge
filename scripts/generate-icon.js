#!/usr/bin/env node
/**
 * Generates the marketplace icon (images/icon.png) deterministically with pure
 * Node — no canvas libraries, no network. Re-run any time:
 *
 *   node scripts/generate-icon.js
 *
 * The design: deep-blue rounded square, a white bridge arc spanning between a
 * cloud glyph (left) and a code-window glyph (right) — bold shapes only, so it
 * stays legible at 16x16 in the activity bar.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 128;
const RADIUS = 24;

// --- tiny raster helpers -----------------------------------------------------

function createCanvas(size) {
  const data = Buffer.alloc(size * size * 4); // RGBA, transparent
  return { size, data };
}

function setPixel(canvas, x, y, [r, g, b, a = 255]) {
  if (x < 0 || y < 0 || x >= canvas.size || y >= canvas.size) return;
  const i = (y * canvas.size + x) * 4;
  canvas.data[i] = r;
  canvas.data[i + 1] = g;
  canvas.data[i + 2] = b;
  canvas.data[i + 3] = a;
}

function fillRect(canvas, x0, y0, w, h, color) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      setPixel(canvas, x, y, color);
    }
  }
}

function fillRoundedRect(canvas, x0, y0, w, h, radius, color) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const dx = Math.max(x0 + radius - x, 0, x - (x0 + w - radius - 1));
      const dy = Math.max(y0 + radius - y, 0, y - (y0 + h - radius - 1));
      if (dx * dx + dy * dy <= radius * radius || (dx === 0 && dy === 0)) {
        setPixel(canvas, x, y, color);
      }
    }
  }
}

function fillCircle(canvas, cx, cy, r, color) {
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r * r) setPixel(canvas, x, y, color);
    }
  }
}

/** Stroke a quadratic Bezier with a thick brush */
function strokeQuadratic(canvas, p0, p1, p2, thickness, color) {
  const steps = 400;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0];
    const y = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1];
    const r = Math.floor(thickness / 2);
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy <= r * r) setPixel(canvas, Math.round(x + dx), Math.round(y + dy), color);
      }
    }
  }
}

// --- PNG encoding (IHDR + IDAT + IEND) --------------------------------------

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

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function encodePng(canvas) {
  const { size, data } = canvas;
  // Raw scanlines, each prefixed with filter byte 0 (None)
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    data.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); // width
  ihdr.writeUInt32BE(size, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- compose the icon --------------------------------------------------------

const BG = [11, 13, 16]; // #0B0D10 — near-black
const WHITE = [255, 255, 255];

const canvas = createCanvas(SIZE);

// Background rounded square
fillRoundedRect(canvas, 0, 0, SIZE, SIZE, RADIUS, BG);

// --- Row 1: two endpoints ------------------------------------------------
// Left — cloud (flat, three circles + base)
fillCircle(canvas, 34, 46, 8, WHITE);
fillCircle(canvas, 45, 41, 10, WHITE);
fillCircle(canvas, 55, 47, 7, WHITE);
fillRect(canvas, 34, 46, 22, 7, WHITE);

// Right — code window (outline, title bar, two antenna dots)
fillRoundedRect(canvas, 76, 36, 30, 22, 4, WHITE);
fillRoundedRect(canvas, 79, 42, 24, 13, 2, BG); // hollow interior
fillRect(canvas, 79, 38, 24, 3, BG); // title bar separator
fillRect(canvas, 80, 31, 2, 6, WHITE); // antenna strokes
fillRect(canvas, 100, 31, 2, 6, WHITE);

// --- Row 2: the bridge ----------------------------------------------------
// Arc under both endpoints
strokeQuadratic(canvas, [30, 96], [64, 74], [98, 96], 8, WHITE);

// Deck
fillRect(canvas, 20, 100, 88, 6, WHITE);

// Endpoint dots where the arc meets the deck
fillCircle(canvas, 30, 96, 7, WHITE);
fillCircle(canvas, 98, 96, 7, WHITE);

const outPath = path.join(__dirname, '..', 'images', 'icon.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, encodePng(canvas));
console.log(`Wrote ${outPath} (${fs.statSync(outPath).size} bytes, ${SIZE}x${SIZE})`);