/**
 * Phase 1 gate (ROADMAP.md): in-browser SITL arms, responds to RC steps,
 * runs ≥2 kHz virtual PID loop faster than real-time.
 *
 * Runs in Node against the built WASM artifact — same V8 engine as Chrome,
 * so the perf gate transfers. The browser environment is additionally
 * validated by the running app (crossOriginIsolated handshake).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight, StateIndex } from '../betaflight';
import { AER_OFFICIAL_FC_TUNE, FC_TUNE_SETTING_NAMES } from '../../physics/aircraft';

// dist artifact of the sibling GPLv3 repo
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

const DT_US = 125; // 8 kHz scheduler tick

let bf: Betaflight;

function setLevelState() {
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1.0;
  bf.state[StateIndex.BARO_PA] = 101325.0;
}

function setRC(roll: number, pitch: number, thr: number, yaw: number, aux1: number, aux2 = 1000) {
  bf.rc[0] = roll;
  bf.rc[1] = pitch;
  bf.rc[2] = thr;
  bf.rc[3] = yaw;
  bf.rc[4] = aux1;
  bf.rc[5] = aux2;
  for (let i = 6; i < 16; i++) bf.rc[i] = 1000;
  bf.rcFrame();
}

/** Step virtual time while refreshing RC at 50 Hz. */
function fly(ms: number) {
  const steps = Math.round((ms * 1000) / DT_US);
  for (let i = 0; i < steps; i++) {
    bf.step(DT_US);
    if (bf.microsVirtual % 20000 === 0) bf.rcFrame();
  }
}

beforeAll(async () => {
  bf = await Betaflight.create(createBetaflightModule, {
    onPrint: () => {},
    onPrintErr: () => {},
  });
  setLevelState();
  setRC(1500, 1500, 1000, 1500, 1000);
  fly(8000); // boot, gyro cal, boot grace

  // map ARM to AUX1 via CLI, save (soft-reboots), wait out grace again
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('aux 1 35 1 1700 2100 0 0');
  bf.cliCommand('set rc_smoothing = OFF');
  bf.cliCommand('save', 500);
  setLevelState();
  setRC(1500, 1500, 1000, 1500, 1000);
  fly(8000);
}, 120_000);

describe('Phase 1 gate: SITL-in-WASM lockstep bridge', () => {
  it('boots with all virtual sensors detected', () => {
    expect(bf.armingDisableFlags).toBe(0);
    expect(bf.rebootCount).toBeGreaterThanOrEqual(1); // the CLI save
  });

  it('arms via AUX switch', () => {
    setRC(1500, 1500, 1000, 1500, 1800);
    fly(500);
    expect(bf.armed).toBe(true);
    // motors at configured idle (5.5%), not zero, not spun up
    for (let m = 0; m < 4; m++) {
      expect(bf.motors[m]).toBeGreaterThan(0.03);
      expect(bf.motors[m]).toBeLessThan(0.1);
    }
  });

  it('responds to a throttle step', () => {
    setRC(1500, 1500, 1600, 1500, 1800);
    fly(300);
    for (let m = 0; m < 4; m++) {
      expect(bf.motors[m]).toBeGreaterThan(0.5);
      expect(bf.motors[m]).toBeLessThan(0.7);
    }
  });

  it('produces differential motor output on a roll command', () => {
    setRC(1900, 1500, 1600, 1500, 1800);
    fly(300);
    const m = [...bf.motors.slice(0, 4)];
    const spread = Math.max(...m) - Math.min(...m);
    expect(spread).toBeGreaterThan(0.3); // strong differential (no gyro feedback)
    setRC(1500, 1500, 1000, 1500, 1000); // disarm for later tests
    fly(300);
  });

  it('exports genuine Betaflight turtle/crash-flip mode state', () => {
    setRC(1500, 1500, 1000, 1500, 1000, 1800);
    fly(200);
    setRC(1900, 1500, 1000, 1500, 1800, 1800);
    fly(500);
    expect(bf.armed).toBe(true);
    expect(bf.crashFlipActive).toBe(true);
    setRC(1500, 1500, 1000, 1500, 1000, 1000);
    fly(300);
  });

  it('stick to rcCommand latency is under 5 ms of virtual time', () => {
    setRC(1500, 1500, 1000, 1500, 1000);
    fly(200);
    bf.rc[0] = 1900;
    bf.rcFrame();
    let steps = 0;
    while (Math.abs(bf.rcCommand(0)) < 1 && steps < 8000) {
      bf.step(DT_US);
      steps++;
    }
    expect(steps * 0.125).toBeLessThan(5);
    bf.rc[0] = 1500;
    bf.rcFrame();
  });

  it('runs the 8 kHz virtual loop faster than real-time (gate: >1x, expect ≫10x)', () => {
    const t0 = performance.now();
    fly(1000); // one virtual second = 8000 steps
    const wallMs = performance.now() - t0;
    const ratio = 1000 / wallMs;
    // eslint-disable-next-line no-console
    console.log(`8 kHz lockstep: ${wallMs.toFixed(1)} ms wall per virtual second (${ratio.toFixed(0)}x real-time)`);
    expect(ratio).toBeGreaterThan(4); // 4x at 8 kHz ≡ >2 kHz requirement with huge margin
  });

  it('persists config through EEPROM round-trip', async () => {
    const eeprom = bf.readEeprom();
    expect(eeprom.length).toBe(32768);
    const bf2 = await Betaflight.create(createBetaflightModule, {
      eeprom,
      onPrint: () => {},
      onPrintErr: () => {},
    });
    // the saved aux mapping must survive into the new instance
    bf2.state.set(bf.state);
    bf2.run(3000); // boot + gyro cal before poking the CLI
    const banner = bf2.cliEnter();
    expect(banner).toContain('CLI');
    // NOTE: 'aux 0' (index without full args) is a SETTER that zeroes the
    // entry (cli.c backwards-compat parsing) — always query with bare 'aux'.
    const out = bf2.cliCommand('aux');
    expect(out).toContain('aux 0 0 0 1700 2100');
  }, 60_000);

  it('includes the real Betaflight RPM limiter used by spec aircraft', () => {
    bf.cliEnter();
    const out = [
      bf.cliCommand('get rpm_limit'),
      bf.cliCommand('get rpm_limit_value'),
      bf.cliCommand('get motor_kv'),
    ].join('\n');
    expect(out).toContain('rpm_limit =');
    expect(out).toContain('rpm_limit_value =');
    expect(out).toContain('motor_kv =');
    bf.cliCommand('exit', 400);
  });

  it('accepts every translated AER official filter/tune setting', () => {
    bf.cliEnter();
    let output = '';
    for (const name of FC_TUNE_SETTING_NAMES) output += bf.cliCommand(`get ${name}`, 30);
    expect(output).not.toContain('INVALID NAME');
    for (const [name, value] of Object.entries(AER_OFFICIAL_FC_TUNE)) {
      output += bf.cliCommand(`set ${name} = ${value}`, 30);
    }
    expect(output).not.toContain('###ERROR');
    bf.cliCommand('exit', 400);
  });
});
