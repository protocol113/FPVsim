/**
 * Phase 4 gate (ROADMAP.md): spectrum test.
 *  - pre-filter gyro FFT shows motor peaks tracking RPM (proves the analytic
 *    vibration synthesis reaches the FC at the gyro-callback rate)
 *  - post-filter shows them notched (proves the filter chain — including the
 *    RPM filter driven by synthetic eRPM — does real work)
 *  - disabling the RPM filter in the CLI visibly changes the post-filter
 *    spectrum at the motor fundamental
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { SimLoop } from '../loop';
import { defaultParams } from '../../physics/params';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

const FFT_N = 4096;
const SAMPLE_HZ = 8000;
const DEG2RAD = Math.PI / 180;

/** Radix-2 in-place FFT, returns magnitude spectrum of a Hann-windowed input. */
function magnitudeSpectrum(samples: Float64Array): Float64Array {
  const n = samples.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    re[i] = (samples[i] - mean) * w;
  }
  // bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1;
      let cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nwr;
      }
    }
  }
  const mag = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) mag[i] = Math.hypot(re[i], im[i]) / n;
  return mag;
}

const binHz = SAMPLE_HZ / FFT_N;
const binOf = (hz: number) => Math.round(hz / binHz);
/** Peak magnitude within ±3 bins of a frequency. */
function peakNear(mag: Float64Array, hz: number): number {
  const c = binOf(hz);
  let m = 0;
  for (let i = Math.max(1, c - 3); i <= Math.min(mag.length - 1, c + 3); i++) {
    m = Math.max(m, mag[i]);
  }
  return m;
}
/** Median magnitude in a band, excluding ±4 bins around `excludeHz`. */
function noiseFloor(mag: Float64Array, fromHz: number, toHz: number, excludeHz: number): number {
  const vals: number[] = [];
  const ex = binOf(excludeHz);
  for (let i = binOf(fromHz); i <= binOf(toHz); i++) {
    if (Math.abs(i - ex) > 4 && i > 0 && i < mag.length) vals.push(mag[i]);
  }
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)] ?? 0;
}

let loop: SimLoop;

async function makeLoop(extraCli: string[] = []): Promise<SimLoop> {
  const bf = await Betaflight.create(createBetaflightModule, {
    onPrint: () => {},
    onPrintErr: () => {},
  });
  bf.state.fill(0);
  bf.state[5] = -9.81;
  bf.state[6] = 1;
  bf.state[10] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('set motor_poles = 14');
  bf.cliCommand('set dshot_bidir = ON');
  for (const c of extraCli) bf.cliCommand(c);
  bf.cliCommand('save', 500);
  const l = new SimLoop(bf, defaultParams);
  return l;
}

/** Arm at altitude and hold a steady mid throttle for stable motor RPM. */
function armAndHover(l: SimLoop): void {
  l.setRC(1500, 1500, 1000, 1500, 1000);
  l.quad.reset(0);
  l.run(6000);
  l.setRC(1500, 1500, 1000, 1500, 1800);
  l.run(300);
  if (!l.bf.armed) {
    throw new Error(`arm failed: 0x${l.bf.armingDisableFlags.toString(16)}`);
  }
  l.quad.s.position[2] = -30;
  l.setRC(1500, 1500, 1320, 1500, 1800);
  l.run(2500); // settle rpm + filters
}

/** Collect pre/post-filter roll-gyro samples at the SITL tick rate. */
function collectSpectra(l: SimLoop): { pre: Float64Array; post: Float64Array; f0: number } {
  const pre = new Float64Array(FFT_N);
  const post = new Float64Array(FFT_N);
  let idx = 0;
  l.onSitlTick = () => {
    if (idx < FFT_N) {
      pre[idx] = l.bf.gyroPrefilter(0);
      post[idx] = l.bf.gyroPostfilter(0);
      idx++;
    }
  };
  while (idx < FFT_N) l.stepPhysics();
  l.onSitlTick = null;
  const rpmMean =
    ([0, 1, 2, 3].reduce((a, m) => a + l.quad.s.motorOmega[m], 0) / 4 / (2 * Math.PI)) * 60;
  return { pre: magnitudeSpectrum(pre), post: magnitudeSpectrum(post), f0: rpmMean / 60 };
}

beforeAll(async () => {
  loop = await makeLoop();
}, 120_000);

describe('Phase 4 gate: filters do real work', () => {
  let preAtF0 = 0;
  let postAtF0 = 0;
  let f0 = 0;

  it('pre-filter gyro spectrum shows the motor fundamental tracking RPM', () => {
    armAndHover(loop);
    const s = collectSpectra(loop);
    f0 = s.f0;
    preAtF0 = peakNear(s.pre, f0);
    postAtF0 = peakNear(s.post, f0);
    const floor = noiseFloor(s.pre, f0 - 60, f0 + 60, f0);
    // eslint-disable-next-line no-console
    console.log(
      `f0=${f0.toFixed(0)} Hz, pre peak ${preAtF0.toFixed(4)}, floor ${floor.toFixed(5)}, post peak ${postAtF0.toFixed(5)}`,
    );
    // the RPM filter must be tracking the injected eRPM
    // eslint-disable-next-line no-console
    console.log('rpm filter sees:', [0,1,2,3].map((m) => loop.bf.motorHz(m).toFixed(0)).join(','), 'Hz');
    expect(Math.abs(loop.bf.motorHz(0) - f0)).toBeLessThan(f0 * 0.1);
    expect(f0).toBeGreaterThan(150); // sane motor fundamental
    expect(f0).toBeLessThan(500);
    expect(preAtF0).toBeGreaterThan(floor * 8); // clear peak above local floor
  }, 120_000);

  it('post-filter spectrum has the motor peak strongly attenuated', () => {
    expect(postAtF0).toBeLessThan(preAtF0 / 8);
  });

  it('harmonic 2 also visible pre-filter and attenuated post-filter', () => {
    const s = collectSpectra(loop);
    const pre2 = peakNear(s.pre, 2 * s.f0);
    const post2 = peakNear(s.post, 2 * s.f0);
    // eslint-disable-next-line no-console
    console.log(`2f0=${(2 * s.f0).toFixed(0)} Hz, pre ${pre2.toFixed(4)}, post ${post2.toFixed(5)}`);
    expect(pre2).toBeGreaterThan(0.0005);
    expect(post2).toBeLessThan(pre2 / 4);
  }, 120_000);

  it('bent-prop gyro signature follows RPM and physical blade count', () => {
    const healthy = collectSpectra(loop);
    loop.quad.s.propBend[0] = -0.65; // downward, arm-striking tri-blade
    const damaged = collectSpectra(loop);
    const damagedMotorHz = loop.bf.motorHz(0);
    loop.quad.s.propBend[0] = 0;
    const healthy1x = peakNear(healthy.pre, healthy.f0);
    // Damage makes the FC work the affected motor differently, so follow that
    // rotor's actual eRPM rather than the four-motor mean.
    const damaged1x = peakNear(damaged.pre, damagedMotorHz);
    const damagedBladePass = peakNear(damaged.pre, damagedMotorHz * loop.quad.p.propBladeCount);
    // Coherent damage can add or subtract at a particular FFT window phase;
    // require a material RPM-locked spectral change rather than assuming the
    // amplitudes always sum constructively.
    expect(Math.abs(damaged1x - healthy1x)).toBeGreaterThan(healthy1x * 0.2);
    expect(damagedBladePass).toBeGreaterThan(0.001);
  }, 120_000);

  it('snapped and crumpled prop damage creates severe RPM-locked imbalance', () => {
    const healthy = collectSpectra(loop);
    loop.quad.s.propBladesMissing[0] = 1;
    loop.quad.s.propCrumple[1] = 0.8;
    const damaged = collectSpectra(loop);
    loop.quad.s.propBladesMissing[0] = 0;
    loop.quad.s.propCrumple[1] = 0;
    const healthy1x = peakNear(healthy.pre, healthy.f0);
    const damaged1x = peakNear(damaged.pre, damaged.f0);
    expect(Math.abs(damaged1x - healthy1x)).toBeGreaterThan(healthy1x * 0.5);
    expect(peakNear(damaged.pre, damaged.f0 * 4)).toBeGreaterThan(0.001);
  }, 120_000);

  it('camera/frame shake scales from light through severe flyable damage', async () => {
    const damageLoop = await makeLoop();
    armAndHover(damageLoop);
    const bend = [0.48, -0.38, 0.22, -0.12];
    const crumple = [0.55, 0.25, 0, 0.12];
    const delam = [0.65, 0.28, 0.08, 0];
    const measure = (severity: number): { camera: number; bodyRate: number } => {
      for (let m = 0; m < 4; m++) {
        damageLoop.quad.s.propBend[m] = bend[m] * severity;
        damageLoop.quad.s.propCrumple[m] = crumple[m] * severity;
        damageLoop.quad.s.armDelamination[m] = delam[m] * severity;
      }
      let sumSq = 0;
      let bodyRateSq = 0;
      const n = 2048;
      for (let i = 0; i < n; i++) {
        damageLoop.stepPhysics();
        const a = damageLoop.cameraShakeAngle;
        sumSq += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
        const w = damageLoop.quad.s.omega;
        bodyRateSq += w[0] * w[0] + w[1] * w[1] + w[2] * w[2];
      }
      return { camera: Math.sqrt(sumSq / n), bodyRate: Math.sqrt(bodyRateSq / n) };
    };
    const light = measure(0.22);
    const moderate = measure(0.55);
    const severe = measure(1);
    // eslint-disable-next-line no-console
    console.log('camera shake RMS deg', {
      light: light.camera / DEG2RAD,
      moderate: moderate.camera / DEG2RAD,
      severe: severe.camera / DEG2RAD,
      bodyRateLight: light.bodyRate / DEG2RAD,
      bodyRateModerate: moderate.bodyRate / DEG2RAD,
      bodyRateSevere: severe.bodyRate / DEG2RAD,
    });
    expect(light.camera).toBeGreaterThan(0.01 * DEG2RAD);
    expect(moderate.camera).toBeGreaterThan(light.camera * 1.8);
    expect(severe.camera).toBeGreaterThan(moderate.camera * 1.5);
    expect(severe.bodyRate).toBeGreaterThan(light.bodyRate * 1.5);
  }, 120_000);

  it('backing out of throttle calms a damaged prop and resonant arm', async () => {
    const damageLoop = await makeLoop();
    armAndHover(damageLoop);
    const q = damageLoop.quad.s;
    q.propBend.set([0.48, -0.38, 0.22, -0.12]);
    q.propCrumple.set([0.55, 0.25, 0, 0.12]);
    q.armDelamination.set([0.65, 0.28, 0.08, 0]);
    const sample = (throttle: number): { rpm: number; camera: number; bodyRate: number } => {
      damageLoop.setRC(1500, 1500, throttle, 1500, 1800);
      damageLoop.run(500);
      let cameraSq = 0;
      let rateSq = 0;
      let rpmSum = 0;
      const n = 2048;
      for (let i = 0; i < n; i++) {
        damageLoop.stepPhysics();
        const a = damageLoop.cameraShakeAngle;
        cameraSq += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
        rateSq += q.omega[0] * q.omega[0] + q.omega[1] * q.omega[1] + q.omega[2] * q.omega[2];
        rpmSum += q.motorOmega[0] * 60 / (2 * Math.PI);
      }
      return {
        rpm: rpmSum / n,
        camera: Math.sqrt(cameraSq / n),
        bodyRate: Math.sqrt(rateSq / n),
      };
    };
    const reduced = sample(1120);
    const race = sample(1500);
    // eslint-disable-next-line no-console
    console.log('damaged throttle management', {
      reducedRpm: reduced.rpm,
      raceRpm: race.rpm,
      reducedCameraDeg: reduced.camera / DEG2RAD,
      raceCameraDeg: race.camera / DEG2RAD,
      reducedBodyRateDegS: reduced.bodyRate / DEG2RAD,
      raceBodyRateDegS: race.bodyRate / DEG2RAD,
    });
    expect(race.rpm).toBeGreaterThan(reduced.rpm * 1.25);
    expect(race.camera).toBeGreaterThan(reduced.camera * 1.5);
    expect(race.bodyRate).toBeGreaterThan(reduced.bodyRate * 1.2);
  }, 120_000);

  it('disabling the RPM filter in the CLI visibly changes the post-filter spectrum', async () => {
    // Isolate RPM filtering: the real dynamic notch now also catches f0, so
    // leave it disabled on both sides of this comparison.
    const rpmOn = await makeLoop(['set dyn_notch_count = 0']);
    armAndHover(rpmOn);
    const onSpectrum = collectSpectra(rpmOn);
    const rpmOnAtF0 = peakNear(onSpectrum.post, onSpectrum.f0);
    const rpmOff = await makeLoop(['set dyn_notch_count = 0', 'set rpm_filter_harmonics = 0']);
    armAndHover(rpmOff);
    const offSpectrum = collectSpectra(rpmOff);
    const rpmOffAtF0 = peakNear(offSpectrum.post, offSpectrum.f0);
    // eslint-disable-next-line no-console
    console.log(
      `RPM filter ON: post@f0 ${rpmOnAtF0.toFixed(5)} | OFF: post@f0 ${rpmOffAtF0.toFixed(5)}`,
    );
    // without the RPM notches the fundamental leaks through measurably more
    expect(rpmOffAtF0).toBeGreaterThan(rpmOnAtF0 * 2);
  }, 120_000);
});
