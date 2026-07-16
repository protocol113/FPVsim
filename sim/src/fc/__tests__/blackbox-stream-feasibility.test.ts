import { describe, expect, it } from 'vitest';
import { Betaflight, StateIndex } from '../betaflight';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - generated Emscripten module has no declarations
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

function setLevelState(bf: Betaflight): void {
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;
}

function setRc(bf: Betaflight, throttle: number, arm: boolean): void {
  bf.rc.fill(1000);
  bf.rc[0] = 1500;
  bf.rc[1] = 1500;
  bf.rc[2] = throttle;
  bf.rc[3] = 1500;
  bf.rc[4] = arm ? 1800 : 1000;
  bf.rcFrame();
}

function fly(bf: Betaflight, ms: number): void {
  const steps = Math.round(ms * 8);
  for (let step = 0; step < steps; step++) {
    bf.step(125);
    if (step % 160 === 0) bf.rcFrame();
  }
}

describe('live virtual Blackbox stream feasibility', () => {
  it('exposes a growing log whose emitted prefix remains immutable while armed', async () => {
    const bf = await Betaflight.create(createBetaflightModule, {
      onPrint: () => {},
      onPrintErr: () => {},
    });
    setLevelState(bf);
    setRc(bf, 1000, false);
    fly(bf, 4_000);

    bf.cliEnter();
    bf.cliCommand('aux 0 0 0 1700 2100 0 0');
    bf.cliCommand('set blackbox_device = VIRTUAL');
    bf.cliCommand('save', 500);
    setLevelState(bf);
    setRc(bf, 1000, false);
    fly(bf, 6_000);

    setRc(bf, 1000, true);
    fly(bf, 500);
    expect(bf.armed).toBe(true);
    setRc(bf, 1450, true);
    fly(bf, 500);
    const fs = (bf as unknown as { mod: { FS: {
      readdir(path: string): string[];
      readFile(path: string): Uint8Array;
    } } }).mod.FS;
    const rootFiles = fs.readdir('/');
    const name = rootFiles.find((entry) => /^LOG\d{5}\.BF$/.test(entry));
    expect(name).toMatch(/^LOG\d{5}\.BF$/);
    const first = fs.readFile(`/${name}`);
    expect(first.length).toBeGreaterThan(1_000);

    fly(bf, 750);
    const second = fs.readFile(`/${name}`);
    expect(second.length).toBeGreaterThan(first.length);
    expect(second.subarray(0, first.length)).toEqual(first);

    // eslint-disable-next-line no-console
    console.log('live Blackbox growth', {
      file: name,
      firstBytes: first.length,
      secondBytes: second.length,
      appendedBytes: second.length - first.length,
    });
  }, 120_000);
});
