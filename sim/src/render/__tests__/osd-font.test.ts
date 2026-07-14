/**
 * MAX7456 .mcm font parsing — validated against the real Betaflight default
 * font shipped in public/bf/ (GPL, from betaflight-configurator).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseMcm } from '../osd';

const fontText = readFileSync(join(__dirname, '../../../public/bf/osd_font_default.mcm'), 'utf8');

/** Count white (0b10) pixels of one glyph in the parsed 64-byte-per-char data. */
function whitePixels(bytes: Uint8Array, ch: number): number {
  let n = 0;
  for (let px = 0; px < 12 * 18; px++) {
    const byte = bytes[ch * 64 + (px >> 2)];
    if (((byte >> (6 - 2 * (px & 3))) & 0b11) === 0b10) n++;
  }
  return n;
}

describe('MAX7456 font parsing', () => {
  it('parses 256 glyphs from the shipped default font', () => {
    const bytes = parseMcm(fontText);
    expect(bytes.length).toBe(256 * 64);
  });

  it('ASCII glyphs have ink, blank does not', () => {
    const bytes = parseMcm(fontText);
    expect(whitePixels(bytes, 0x20)).toBe(0); // space
    for (const c of 'A0V:.') {
      expect(whitePixels(bytes, c.charCodeAt(0))).toBeGreaterThan(2);
    }
  });

  it('rejects non-mcm content', () => {
    expect(() => parseMcm('not a font')).toThrow();
  });
});
