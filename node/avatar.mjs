// Procedural 512x512 PNG avatar generator for Kestrel Meridian Equities (Node 22+, stdlib only).
// Draws a midnight-slate compass horizon with a gold meridian arc and rising candlestick motif.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 512;
const CX = 256;
const CY = 256;

const BG_TOP = [12, 24, 42];
const BG_BOT = [22, 46, 68];
const RING_GOLD = [232, 188, 92];
const TEAL_GLOW = [52, 198, 178];
const CORAL = [230, 108, 86];
const IVORY = [244, 246, 250];

function lerp(a, b, t) {
  const u = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * u),
    Math.round(a[1] + (b[1] - a[1]) * u),
    Math.round(a[2] + (b[2] - a[2]) * u),
  ];
}

function renderPixel(x, y) {
  const dx = x - CX;
  const dy = y - CY;
  const r = Math.hypot(dx, dy);
  let col = lerp(BG_TOP, BG_BOT, y / SIZE);

  // Soft radial halo behind emblem
  if (r < 220) {
    const glow = Math.pow(1 - r / 220, 2) * 0.28;
    col = lerp(col, TEAL_GLOW, glow);
  }

  // Outer meridian rings
  if (Math.abs(r - 196) < 4.2) return RING_GOLD;
  if (Math.abs(r - 178) < 1.8) return lerp(col, RING_GOLD, 0.55);

  // Compass ticks at N/E/S/W
  if ((Math.abs(dx) < 3 && Math.abs(dy) >= 164 && Math.abs(dy) <= 212) ||
      (Math.abs(dy) < 3 && Math.abs(dx) >= 164 && Math.abs(dx) <= 212)) {
    return IVORY;
  }

  // Meridian latitude arc
  const arcY = 296 - 24 * Math.cos((dx / 170) * Math.PI * 0.5);
  if (r < 174 && Math.abs(y - arcY) < 2.2) {
    return lerp(col, RING_GOLD, 0.65);
  }

  // Five stylized ascending momentum bars inside the meridian ring
  const bars = [
    { cx: 168, top: 274, bot: 326, color: CORAL },
    { cx: 212, top: 244, bot: 312, color: TEAL_GLOW },
    { cx: 256, top: 204, bot: 294, color: TEAL_GLOW },
    { cx: 300, top: 168, bot: 266, color: RING_GOLD },
    { cx: 344, top: 138, bot: 238, color: IVORY },
  ];
  for (const bar of bars) {
    if (Math.abs(x - bar.cx) <= 11 && y >= bar.top && y <= bar.bot) {
      return bar.color;
    }
    if (Math.abs(x - bar.cx) <= 2 && y >= bar.top - 16 && y <= bar.bot + 16) {
      return lerp(bar.color, IVORY, 0.35);
    }
  }

  return col;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), data.length + 8);
  return out;
}

function buildPng() {
  const stride = SIZE * 3 + 1;
  const raw = Buffer.alloc(SIZE * stride);
  for (let y = 0; y < SIZE; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < SIZE; x += 1) {
      const rgb = renderPixel(x, y);
      raw[rowOff + 1 + x * 3] = rgb[0];
      raw[rowOff + 2 + x * 3] = rgb[1];
      raw[rowOff + 3 + x * 3] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const outPath = resolve(process.argv[2] ?? '../assets/avatar.png');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, buildPng());
console.log(`Generated avatar PNG at ${outPath}`);
