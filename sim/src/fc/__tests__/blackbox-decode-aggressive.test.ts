import { describe, expect, it } from 'vitest';
import { Betaflight, StateIndex } from '../betaflight';
import { BlackboxDecoder, type BlackboxFrame } from '../blackbox-decoder';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - generated Emscripten module has no declarations
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

function level(bf: Betaflight): void {
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;
}

function rc(bf: Betaflight, throttle: number, arm: boolean): void {
  bf.rc.fill(1000);
  bf.rc[0] = 1500;
  bf.rc[1] = 1500;
  bf.rc[2] = throttle;
  bf.rc[3] = 1500;
  bf.rc[4] = arm ? 1800 : 1000;
  bf.rcFrame();
}

function advance(bf: Betaflight, ms: number): void {
  for (let step = 0; step < Math.round(ms * 8); step++) {
    bf.step(125);
    if (step % 160 === 0) bf.rcFrame();
  }
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

describe('semantic Blackbox decoding under aggressive flight', () => {
  it('incrementally decodes gyro, PID, RC and motor responses with the commanded signs', async () => {
    const bf = await Betaflight.create(createBetaflightModule, { onPrint: () => {}, onPrintErr: () => {} });
    level(bf);
    rc(bf, 1000, false);
    advance(bf, 4_000);
    bf.cliEnter();
    bf.cliCommand('aux 0 0 0 1700 2100 0 0');
    bf.cliCommand('set blackbox_device = VIRTUAL');
    bf.cliCommand('set blackbox_sample_rate = 1/8');
    bf.cliCommand('set runaway_takeoff_prevention = OFF');
    bf.cliCommand('save', 500);
    level(bf);
    rc(bf, 1000, false);
    advance(bf, 6_000);
    rc(bf, 1000, true);
    advance(bf, 500);
    expect(bf.armed).toBe(true);
    rc(bf, 1250, true);
    advance(bf, 300);

    const phases: Record<string, [number, number]> = {};
    const flyPhase = (name: string, durationMs: number, throttle: number, gyro: [number, number, number]) => {
      const start = bf.microsVirtual;
      rc(bf, throttle, true);
      bf.state[StateIndex.GYRO_ROLL] = gyro[0];
      bf.state[StateIndex.GYRO_PITCH] = gyro[1];
      bf.state[StateIndex.GYRO_YAW] = gyro[2];
      advance(bf, durationMs);
      phases[name] = [start + 50_000, bf.microsVirtual - 20_000];
    };
    flyPhase('rollPositive', 300, 1500, [8, 0, 0]);
    flyPhase('rollNegative', 300, 1500, [-8, 0, 0]);
    flyPhase('pitchPositive', 300, 1500, [0, 7, 0]);
    flyPhase('pitchNegative', 300, 1500, [0, -7, 0]);
    flyPhase('yawPositive', 300, 1500, [0, 0, 6]);
    flyPhase('yawNegative', 300, 1500, [0, 0, -6]);
    flyPhase('fullThrottle', 350, 1950, [3, -2, 2]);
    flyPhase('lowThrottle', 350, 1100, [-3, 2, -2]);

    const log = bf.readLatestBlackbox();
    expect(log?.name).toMatch(/^LOG\d{5}\.BF$/);
    const decoder = new BlackboxDecoder();
    const frames: BlackboxFrame[] = [];
    const chunkSizes = [1, 17, 251, 4093, 29, 8191];
    for (let offset = 0, chunk = 0; offset < log!.data.length; chunk++) {
      const end = Math.min(log!.data.length, offset + chunkSizes[chunk % chunkSizes.length]);
      frames.push(...decoder.push(log!.data.subarray(offset, end)));
      offset = end;
    }

    expect(frames.length).toBeGreaterThan(500);
    for (const field of ['time', 'gyroADC[0]', 'gyroADC[1]', 'gyroADC[2]', 'axisP[0]', 'rcCommand[3]', 'motor[0]']) {
      expect(decoder.header?.fields).toContain(field);
    }
    const samples = (phase: string, field: string) => frames
      .filter((frame) => {
        const time = decoder.field(frame, 'time') ?? -1;
        return time >= phases[phase][0] && time <= phases[phase][1];
      })
      .map((frame) => decoder.field(frame, field)!)
      .filter(Number.isFinite);

    const rollPositive = mean(samples('rollPositive', 'gyroADC[0]'));
    const rollNegative = mean(samples('rollNegative', 'gyroADC[0]'));
    const pitchPositive = mean(samples('pitchPositive', 'gyroADC[1]'));
    const pitchNegative = mean(samples('pitchNegative', 'gyroADC[1]'));
    const yawPositive = mean(samples('yawPositive', 'gyroADC[2]'));
    const yawNegative = mean(samples('yawNegative', 'gyroADC[2]'));
    expect(rollPositive).toBeGreaterThan(rollNegative + 500);
    // The SITL bridge's NED body convention maps pitch/yaw into Betaflight's
    // logged sensor axes with the opposite sign; roll is sign-preserving.
    expect(pitchPositive).toBeLessThan(pitchNegative - 500);
    expect(yawPositive).toBeLessThan(yawNegative - 300);

    const highThrottle = mean(samples('fullThrottle', 'rcCommand[3]'));
    const lowThrottle = mean(samples('lowThrottle', 'rcCommand[3]'));
    const highMotor = mean(samples('fullThrottle', 'motor[0]'));
    const lowMotor = mean(samples('lowThrottle', 'motor[0]'));
    expect(highThrottle).toBeGreaterThan(lowThrottle + 500);
    expect(highMotor).toBeGreaterThan(lowMotor + 300);
    expect(Math.max(...samples('rollPositive', 'axisP[0]').map(Math.abs))).toBeGreaterThan(10);

    // eslint-disable-next-line no-console
    console.log('aggressive Blackbox decoded', {
      file: log!.name,
      bytes: log!.data.length,
      frames: frames.length,
      gyroMeans: { rollPositive, rollNegative, pitchPositive, pitchNegative, yawPositive, yawNegative },
      throttle: { highThrottle, lowThrottle },
      motor0: { highMotor, lowMotor },
    });
  }, 120_000);
});
