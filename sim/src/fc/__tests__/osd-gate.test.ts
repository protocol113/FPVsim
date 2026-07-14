/**
 * OSD gate: the REAL Betaflight osd.c/osd_elements.c draw into the virtual
 * character grid exported by the WASM build (overlay/displayport_wasm.c).
 *
 * Proves: FEATURE_OSD boots a displayport under lockstep, the OSD task runs,
 * element positions from CLI config land where configured, telemetry values
 * (battery voltage) render, and the frame counter advances only on change.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight, StateIndex } from '../betaflight';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

const DT_US = 125; // 8 kHz scheduler tick

// Betaflight OSD position encoding: x | y<<5, bit 11 = visible in profile 1.
const OSD_PROFILE_1_FLAG = 0x800;
const osdPos = (x: number, y: number) => (x | (y << 5)) | OSD_PROFILE_1_FLAG;

const VBAT_X = 3;
const VBAT_Y = 11;

let bf: Betaflight;

function setLevelState() {
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1.0;
  bf.state[StateIndex.BARO_PA] = 101325.0;
}

function setRC(roll: number, pitch: number, thr: number, yaw: number, aux1: number) {
  bf.rc[0] = roll;
  bf.rc[1] = pitch;
  bf.rc[2] = thr;
  bf.rc[3] = yaw;
  bf.rc[4] = aux1;
  for (let i = 5; i < 16; i++) bf.rc[i] = 1000;
  bf.rcFrame();
}

function fly(ms: number) {
  const steps = Math.round((ms * 1000) / DT_US);
  for (let i = 0; i < steps; i++) {
    bf.step(DT_US);
    if (bf.microsVirtual % 20000 === 0) bf.rcFrame();
  }
}

function gridString(): string {
  const grid = bf.osdGrid();
  const rows: string[] = [];
  for (let y = 0; y < bf.osdRows; y++) {
    let row = '';
    for (let x = 0; x < bf.osdCols; x++) {
      const c = grid[y * bf.osdCols + x];
      // symbols outside printable ASCII render as '#' for assertions/debug
      row += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '#';
    }
    rows.push(row);
  }
  return rows.join('\n');
}

beforeAll(async () => {
  bf = await Betaflight.create(createBetaflightModule, {
    onPrint: () => {},
    onPrintErr: () => {},
  });
  bf.setBattery(25.2, 1.5); // 6S at storage-ish voltage before ADC settles
  setLevelState();
  setRC(1500, 1500, 1000, 1500, 1000);
  fly(8000); // boot, gyro cal, boot grace

  bf.cliEnter();
  bf.cliCommand('feature OSD');
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('set rc_smoothing = OFF');
  bf.cliCommand(`set osd_vbat_pos = ${osdPos(VBAT_X, VBAT_Y)}`);
  bf.cliCommand('save', 500);
  setLevelState();
  setRC(1500, 1500, 1000, 1500, 1000);
  bf.setBattery(25.2, 1.5);
  fly(8000);
}, 120_000);

describe('OSD gate: real osd.c draws the virtual character grid', () => {
  it('reports an SD PAL grid under lockstep', () => {
    expect(bf.osdCols).toBe(30);
    expect(bf.osdRows).toBe(16);
    expect(bf.osdGrid().length).toBe(480);
  });

  it('has drawn non-blank content (OSD task alive)', () => {
    expect(bf.osdFrame).toBeGreaterThan(0);
    const nonBlank = bf.osdGrid().filter((c) => c !== 0x20 && c !== 0x00).length;
    expect(nonBlank).toBeGreaterThan(5);
  });

  it('renders battery voltage at the configured position', () => {
    const rowStart = VBAT_Y * bf.osdCols;
    const row = gridString().split('\n')[VBAT_Y];
    // vbat element: cell/battery symbol then "25.2" + V symbol (±ADC rounding)
    expect(row).toMatch(/25\.[0-9]/);
    // and it starts where we configured it (symbol at VBAT_X)
    const cells = bf.osdGrid().slice(rowStart + VBAT_X, rowStart + VBAT_X + 6);
    expect(cells.some((c) => c !== 0x20)).toBe(true);
  });

  it('advances the frame counter on content change (armed timer ticking)', () => {
    setRC(1500, 1500, 1000, 1500, 1800); // arm
    fly(500);
    expect(bf.armed).toBe(true);
    const before = bf.osdFrame;
    fly(2500); // fly-time timer + blinking warnings must mutate the grid
    expect(bf.osdFrame).toBeGreaterThan(before);
    setRC(1500, 1500, 1000, 1500, 1000); // disarm
    fly(500);
  });

  it('does not burn frame counts when nothing changes', () => {
    // disarmed, static telemetry: successive short windows should show far
    // fewer counter bumps than cells drawn (change-detection works)
    fly(1000);
    const a = bf.osdFrame;
    fly(1000);
    const b = bf.osdFrame;
    // some elements blink/tick while disarmed; require merely "not redrawing
    // the whole 480-cell screen every 33 ms OSD tick" (that would be ~14400)
    expect(b - a).toBeLessThan(2000);
  });
});
