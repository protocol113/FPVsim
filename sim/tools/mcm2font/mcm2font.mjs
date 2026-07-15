#!/usr/bin/env node
/**
 * mcm2font — convert a Betaflight MAX7456 .mcm OSD font into a vector TTF so
 * the app UI can render in the exact face the pilot sees in the goggles.
 *
 * Each white OSD pixel (2-bit value 0b10) becomes a square contour; horizontal
 * runs are merged per row. Black outline pixels are dropped — the UI adds its
 * own contrast. Uppercase-only fonts get lowercase aliased to the uppercase
 * glyphs; every other non-blank glyph (Betaflight symbols: battery, sats,
 * arrows…) is mapped into the Private Use Area at U+E0xx by .mcm index.
 *
 * Usage: node tools/mcm2font/mcm2font.mjs <in.mcm> <out.ttf> [familyName]
 *
 * The parse logic mirrors sim/src/render/osd.ts parseMcm() — keep in sync.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import opentype from 'opentype.js';

const GLYPH_W = 12;
const GLYPH_H = 18;
const UPM = 1024;
const PX = 56; // font units per OSD pixel (18 * 56 = 1008 ≈ UPM)

const [, , inPath, outPath, familyName = 'BF OSD'] = process.argv;
if (!inPath || !outPath) {
  console.error('usage: mcm2font <in.mcm> <out.ttf> [familyName]');
  process.exit(1);
}

function parseMcm(text) {
  const lines = text.split(/\r?\n/);
  if (!lines[0].startsWith('MAX7456')) throw new Error('not a MAX7456 .mcm font file');
  const bytes = new Uint8Array(256 * 64);
  let n = 0;
  for (let i = 1; i < lines.length && n < bytes.length; i++) {
    const line = lines[i].trim();
    if (line.length !== 8) continue;
    bytes[n++] = parseInt(line, 2);
  }
  if (n < 256 * 64) throw new Error(`truncated .mcm font (${n} bytes)`);
  return bytes;
}

/** 12x18 boolean bitmap of the glyph's white (body) pixels. */
function whitePixels(fontBytes, ch) {
  const grid = [];
  let any = false;
  for (let y = 0; y < GLYPH_H; y++) {
    const row = new Array(GLYPH_W).fill(false);
    for (let x = 0; x < GLYPH_W; x++) {
      const px = y * GLYPH_W + x;
      const byte = fontBytes[ch * 64 + (px >> 2)];
      const two = (byte >> (6 - 2 * (px & 3))) & 0b11;
      if (two === 0b10) { row[x] = true; any = true; }
    }
    grid.push(row);
  }
  return any ? grid : null;
}

/** Merge horizontal runs of set pixels into rect contours on an opentype path. */
function gridToPath(grid, baselineRow) {
  const path = new opentype.Path();
  for (let y = 0; y < GLYPH_H; y++) {
    let x = 0;
    while (x < GLYPH_W) {
      if (!grid[y][x]) { x++; continue; }
      let x2 = x;
      while (x2 < GLYPH_W && grid[y][x2]) x2++;
      const left = x * PX;
      const right = x2 * PX;
      const top = (baselineRow - y) * PX;
      const bottom = (baselineRow - y - 1) * PX;
      path.moveTo(left, bottom);
      path.lineTo(left, top);
      path.lineTo(right, top);
      path.lineTo(right, bottom);
      path.close();
      x = x2;
    }
  }
  return path;
}

const fontBytes = parseMcm(readFileSync(inPath, 'latin1'));

// Baseline: bottom-most white row of '0' (index 0x30) sits on the baseline.
const zero = whitePixels(fontBytes, 0x30);
if (!zero) throw new Error("font has no '0' glyph — cannot derive baseline");
let baselineRow = 0;
for (let y = 0; y < GLYPH_H; y++) if (zero[y].some(Boolean)) baselineRow = y;
baselineRow += 1; // baseline sits just under the last inked row

const advance = GLYPH_W * PX;
const notdef = new opentype.Glyph({
  name: '.notdef', unicode: 0, advanceWidth: advance, path: new opentype.Path(),
});
const space = new opentype.Glyph({
  name: 'space', unicode: 0x20, advanceWidth: advance, path: new opentype.Path(),
});
const glyphs = [notdef, space];

let ascii = 0, aliased = 0, symbols = 0;
for (let ch = 0; ch < 256; ch++) {
  if (ch === 0x20) continue;
  let grid = whitePixels(fontBytes, ch);
  const isAscii = ch >= 0x21 && ch <= 0x7e;
  const isLower = ch >= 0x61 && ch <= 0x7a;
  if (!grid && isLower) {
    grid = whitePixels(fontBytes, ch - 0x20); // alias a-z to A-Z for caps-only fonts
    if (grid) aliased++;
  }
  if (!grid) continue;
  const unicode = isAscii ? ch : 0xe000 + ch;
  if (isAscii && !isLower) ascii++;
  if (!isAscii) symbols++;
  glyphs.push(new opentype.Glyph({
    name: isAscii ? `uni${ch.toString(16).padStart(4, '0').toUpperCase()}` : `osd${ch.toString(16)}`,
    unicode,
    advanceWidth: advance,
    path: gridToPath(grid, baselineRow),
  }));
}

const font = new opentype.Font({
  familyName,
  styleName: 'Regular',
  unitsPerEm: UPM,
  ascender: baselineRow * PX,
  descender: -(GLYPH_H - baselineRow) * PX,
  glyphs,
});

writeFileSync(outPath, Buffer.from(font.toArrayBuffer()));
console.log(
  `${outPath}: ${glyphs.length} glyphs (${ascii} ascii, ${aliased} lowercase aliased, ` +
  `${symbols} symbols at U+E0xx), baseline row ${baselineRow}/18`,
);
