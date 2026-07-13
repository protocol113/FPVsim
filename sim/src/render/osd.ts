/**
 * OSD overlay renderer — draws the Betaflight character grid (written by the
 * real osd.c in the sim worker, read via the SAB OSD region) using a genuine
 * MAX7456 .mcm font, exactly like analog goggles decode it.
 *
 * Performance contract: the worker only publishes when the firmware changed
 * a cell, and update() early-outs on an unchanged frame counter — so a static
 * OSD costs one integer compare per render frame. A redraw repaints an
 * offscreen-composited 2D canvas that the browser compositor overlays on the
 * FPV view; the three.js pipeline is untouched.
 *
 * Font: MAX7456 glyphs are 12x18 px, 2 bits/px (00 black outline, 10 white,
 * 01/11 transparent), 54 data bytes padded to 64 per char, 256 chars.
 */

const GLYPH_W = 12;
const GLYPH_H = 18;
const ATLAS_COLS = 16;
export const OSD_BLANK = 0x20;

/** Parse a .mcm font file into per-char 54-byte bitmaps. */
export function parseMcm(text: string): Uint8Array {
  const lines = text.split(/\r?\n/);
  if (!lines[0].startsWith('MAX7456')) {
    throw new Error('not a MAX7456 .mcm font file');
  }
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

/** Rasterize the 256-glyph atlas once (16x16 grid of 12x18 glyphs). */
function buildAtlas(fontBytes: Uint8Array): HTMLCanvasElement {
  const atlas = document.createElement('canvas');
  atlas.width = ATLAS_COLS * GLYPH_W;
  atlas.height = Math.ceil(256 / ATLAS_COLS) * GLYPH_H;
  const ctx = atlas.getContext('2d')!;
  const img = ctx.createImageData(GLYPH_W, GLYPH_H);
  for (let ch = 0; ch < 256; ch++) {
    img.data.fill(0);
    for (let px = 0; px < GLYPH_W * GLYPH_H; px++) {
      const byte = fontBytes[ch * 64 + (px >> 2)];
      const two = (byte >> (6 - 2 * (px & 3))) & 0b11;
      if (two === 0b01 || two === 0b11) continue; // transparent
      const o = px * 4;
      const v = two === 0b10 ? 255 : 0; // white pixel or black outline
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
      img.data[o + 3] = 255;
    }
    ctx.putImageData(img, (ch % ATLAS_COLS) * GLYPH_W, Math.floor(ch / ATLAS_COLS) * GLYPH_H);
  }
  return atlas;
}

export class OsdOverlay {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private atlas: HTMLCanvasElement;
  private scale: number;
  private lastFrame = -1;
  private rows = 0;
  private cols = 0;

  constructor(fontText: string, scale = 2) {
    this.scale = scale;
    this.atlas = buildAtlas(parseMcm(fontText));
    this.canvas = document.createElement('canvas');
    this.canvas.width = 30 * GLYPH_W * scale;
    this.canvas.height = 16 * GLYPH_H * scale;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.imageSmoothingEnabled = false;
  }

  /** Redraw if `frame` moved. Returns true when a repaint happened. */
  update(frame: number, grid: Uint8Array, rows: number, cols: number): boolean {
    if (frame === this.lastFrame) return false;
    this.lastFrame = frame;
    if (rows !== this.rows || cols !== this.cols) {
      this.rows = rows;
      this.cols = cols;
      this.canvas.width = cols * GLYPH_W * this.scale;
      this.canvas.height = rows * GLYPH_H * this.scale;
      this.ctx.imageSmoothingEnabled = false;
    }
    const { ctx, atlas, scale } = this;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const c = grid[y * cols + x];
        if (c === OSD_BLANK || c === 0) continue;
        ctx.drawImage(
          atlas,
          (c % ATLAS_COLS) * GLYPH_W, Math.floor(c / ATLAS_COLS) * GLYPH_H, GLYPH_W, GLYPH_H,
          x * GLYPH_W * scale, y * GLYPH_H * scale, GLYPH_W * scale, GLYPH_H * scale,
        );
      }
    }
    return true;
  }
}
