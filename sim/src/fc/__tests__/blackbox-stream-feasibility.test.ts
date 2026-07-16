import { describe, expect, it } from 'vitest';
import { Betaflight, StateIndex } from '../betaflight';
import { LiveBlackboxStream } from '../blackbox-stream';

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
    const firstLog = bf.readLatestBlackbox();
    expect(firstLog?.name).toMatch(/^LOG\d{5}\.BF$/);
    const name = firstLog!.name;
    const first = firstLog!.data;
    expect(first.length).toBeGreaterThan(1_000);
    const readable = new TextDecoder('utf-8', { fatal: false }).decode(first);
    expect(readable).toContain('H Product:Blackbox flight data recorder');
    expect(readable).toContain('H Field I name:loopIteration,time');
    expect(readable).toContain('axisP[0]');
    expect(readable).toContain('gyroADC[0]');
    expect(readable).toContain('motor[0]');
    const live = new LiveBlackboxStream('test-boot');
    live.begin('justin-5');
    const initialPacket = live.poll('justin-5', bf);
    expect(initialPacket).toMatchObject({ offset: 0, sourceId: 'justin-5', final: false });
    expect(initialPacket!.summary.frames).toBeGreaterThan(100);

    bf.state[StateIndex.GYRO_ROLL] = 2.4;
    bf.state[StateIndex.GYRO_PITCH] = -1.1;
    fly(bf, 375);
    bf.state[StateIndex.GYRO_ROLL] = -1.8;
    bf.state[StateIndex.GYRO_PITCH] = 0.7;
    fly(bf, 375);
    const second = bf.readLatestBlackbox()!.data;
    expect(second.length).toBeGreaterThan(first.length);
    expect(second.subarray(0, first.length)).toEqual(first);
    const delta = bf.readLatestBlackboxChunk(name, first.length);
    expect(delta).toMatchObject({ name, offset: first.length, size: second.length });
    const appended = delta!.data;
    expect(appended).toEqual(second.subarray(first.length));
    const streamed = live.poll('justin-5', bf, true);
    expect(streamed).toMatchObject({ offset: first.length, size: second.length, final: true });
    expect(streamed!.data).toEqual(appended);
    expect(streamed!.summary.frames).toBeGreaterThan(100);
    expect(streamed!.summary.ranges['gyroADC[0]'].max)
      .toBeGreaterThan(streamed!.summary.ranges['gyroADC[0]'].min);
    const uniquePayloadBytes = new Set(appended).size;
    const nonZeroPayloadBytes = appended.reduce((count, byte) => count + Number(byte !== 0), 0);
    expect(uniquePayloadBytes).toBeGreaterThan(32);
    expect(nonZeroPayloadBytes / appended.length).toBeGreaterThan(0.1);
    expect(appended).toContain('I'.charCodeAt(0));
    expect(appended).toContain('P'.charCodeAt(0));

    // eslint-disable-next-line no-console
    console.log('live Blackbox growth', {
      file: name,
      firstBytes: first.length,
      secondBytes: second.length,
      appendedBytes: second.length - first.length,
      declaredSignals: ['PID', 'gyro', 'motor'],
      uniquePayloadBytes,
      nonZeroPayloadPercent: Math.round(nonZeroPayloadBytes / appended.length * 100),
    });
  }, 120_000);
});
