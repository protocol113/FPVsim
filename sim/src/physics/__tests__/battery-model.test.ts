/**
 * Battery gate: LiPo sag dynamics grounded in real pack behavior
 * (owner report 2026-07-13 + published discharge/HPPC characterization).
 *
 * A fresh 6S race pack must NOT sag hard on brief corner-exit current
 * spikes, MUST droop progressively through a sustained full-throttle pull
 * (the "5 seconds of continuous max throttle" phenomenon), must recover
 * only partially right after load release, and must fall off a cliff when
 * nearly empty. OCV vs charge follows the real flat-middle LiPo curve.
 */
import { describe, it, expect } from 'vitest';
import { QuadDynamics } from '../quad';
import { defaultParams } from '../params';
import { LAP_TWO_BATTERY_SOC } from '../battery-mode';

/** Free-air quad with battery under direct motor command (no FC needed). */
function makeQuad(): QuadDynamics {
  const quad = new QuadDynamics({ ...defaultParams });
  quad.crashEnabled = false;
  quad.reset(500); // far above terrain: pure electrical/aero behavior
  return quad;
}

const DT = 1 / defaultParams.physicsRateHz;

function run(quad: QuadDynamics, cmd: number, seconds: number): { minV: number; endV: number } {
  const steps = Math.round(seconds / DT);
  const u = [cmd, cmd, cmd, cmd];
  let minV = Infinity;
  for (let i = 0; i < steps; i++) {
    quad.step(u, DT);
    // keep it airborne and irrelevant to aero edge cases
    quad.s.position[2] = -500;
    quad.s.velocity[0] = quad.s.velocity[1] = quad.s.velocity[2] = 0;
    minV = Math.min(minV, quad.s.batteryVterm);
  }
  return { minV, endV: quad.s.batteryVterm };
}

describe('battery gate: real-LiPo sag dynamics', () => {
  it('OCV curve has the real LiPo shape (flat middle, cliff at the bottom)', () => {
    const quad = makeQuad();
    const ocvAt = (soc: number): number => {
      quad.s.batterySoC = soc;
      quad.s.batteryVrc1 = quad.s.batteryVrc2 = 0;
      quad.s.batteryCurrent = 0;
      quad.step([0, 0, 0, 0], DT);
      return quad.s.batteryVterm / defaultParams.batteryCells;
    };
    expect(ocvAt(1.0)).toBeCloseTo(4.2, 1);
    // flat mid-region around the 3.75-3.85 resting band
    expect(ocvAt(0.5)).toBeGreaterThan(3.74);
    expect(ocvAt(0.5)).toBeLessThan(3.85);
    const midSlope = ocvAt(0.6) - ocvAt(0.4); // per cell over 20% charge
    expect(midSlope).toBeLessThan(0.09);
    // cliff: the last 15% loses far more voltage than the middle 20%
    const cliff = ocvAt(0.15) - ocvAt(0.0);
    expect(cliff).toBeGreaterThan(midSlope * 2.5);
  });

  it('fresh pack: a 0.4 s burst barely sags vs a 5 s continuous pull', () => {
    // corner exit: cruise, brief wide-open burst
    const burstQuad = makeQuad();
    run(burstQuad, 0.55, 3); // settle at cruise
    const vOC = 4.2 * 6;
    const burst = run(burstQuad, 1.0, 0.4);
    const burstSag = vOC - burst.endV;

    // long straight: same cruise entry, then hold wide open for 5 s
    const holdQuad = makeQuad();
    run(holdQuad, 0.55, 3);
    const at1s = run(holdQuad, 1.0, 1.0);
    const sag1s = vOC - at1s.endV;
    const at5s = run(holdQuad, 1.0, 4.0);
    const sag5s = vOC - at5s.endV;

    // eslint-disable-next-line no-console
    console.log(`sag: burst(0.4s)=${burstSag.toFixed(2)}V, 1s=${sag1s.toFixed(2)}V, 5s=${sag5s.toFixed(2)}V`);
    // Static-thrust WOT (zero airspeed — bench worst case, ~150 A on this
    // setup): a fresh race pack sits a few volts down, never the old 10 V
    // crater. In flight, airspeed unloads the props well below this.
    expect(sag1s).toBeGreaterThan(1.5);
    expect(sag1s).toBeLessThan(4.2);
    // …the corner-blip burst costs less than the settled pull…
    expect(burstSag).toBeLessThan(sag1s);
    // …and the pull keeps dropping — polarization + charge burn build ≥0.4 V
    // between 1 s and 5 s (the owner's "sags after >5 s continuous" feel)
    expect(sag5s - sag1s).toBeGreaterThan(0.4);
  });

  it('releasing the load recovers quickly but only partially (diffusion tail)', () => {
    const quad = makeQuad();
    run(quad, 0.55, 2);
    run(quad, 1.0, 6); // long hard pull charges the slow branch
    const vLoaded = quad.s.batteryVterm;
    run(quad, 0.0, 1.5); // release
    const vAfterRelease = quad.s.batteryVterm;
    const socOcv = ((): number => {
      const probe = makeQuad();
      probe.s.batterySoC = quad.s.batterySoC;
      probe.step([0, 0, 0, 0], DT);
      return probe.s.batteryVterm;
    })();
    // most of the sag snaps back (ohmic + fast branch gone)…
    expect(vAfterRelease - vLoaded).toBeGreaterThan(1.0);
    // …but the diffusion branch still depresses the reading vs resting OCV
    expect(socOcv - vAfterRelease).toBeGreaterThan(0.1);
    // and after a minute of rest it converges to resting OCV
    run(quad, 0.0, 60);
    expect(socOcv - quad.s.batteryVterm).toBeLessThan(0.05);
  });

  it('nearly-empty pack sags much harder PER AMP than a fresh one', () => {
    // A dying pack also draws fewer amps (lower voltage → lower rpm), so the
    // honest comparison is effective resistance (sag per amp) plus the
    // absolute "falls on its face" floor under load.
    const fresh = makeQuad();
    run(fresh, 0.55, 2);
    const freshPull = run(fresh, 1.0, 1.0);
    const freshSagPerAmp = (4.2 * 6 - freshPull.endV) / fresh.s.batteryCurrentLp;

    const tired = makeQuad();
    tired.s.batterySoC = 0.12;
    run(tired, 0.55, 2);
    const probe = makeQuad();
    probe.s.batterySoC = tired.s.batterySoC;
    probe.step([0, 0, 0, 0], DT);
    const tiredOc = probe.s.batteryVterm;
    const tiredPull = run(tired, 1.0, 1.0);
    const tiredSagPerAmp = (tiredOc - tiredPull.endV) / tired.s.batteryCurrentLp;

    // eslint-disable-next-line no-console
    console.log(`sag/A @1s: fresh=${(freshSagPerAmp * 1000).toFixed(2)} mΩ, ~12% pack=${(tiredSagPerAmp * 1000).toFixed(2)} mΩ; tired loaded ${(tiredPull.endV / 6).toFixed(2)} V/cell`);
    expect(tiredSagPerAmp).toBeGreaterThan(freshSagPerAmp * 1.25);
    // and the loaded cell voltage is on its face (< 3.45 V/cell)
    expect(tiredPull.endV / 6).toBeLessThan(3.45);
  });

  it('a depleted pack dies for real — no eternal low-voltage plateau', () => {
    // Owner report 2026-07-13: voltage reached ~14.6 V and hovered there
    // forever under continuous WOT. Real cells collapse once past usable
    // capacity. Start near empty and hold wide open until it dies.
    const quad = makeQuad();
    quad.s.batterySoC = 0.06;
    run(quad, 1.0, 3);
    const vMid = quad.s.batteryVterm;
    run(quad, 1.0, 5);
    const vLater = quad.s.batteryVterm;
    run(quad, 1.0, 15);
    const vDead = quad.s.batteryVterm;
    // eslint-disable-next-line no-console
    console.log(`depletion: 3s=${vMid.toFixed(1)}V, 8s=${vLater.toFixed(1)}V, 23s=${vDead.toFixed(1)}V, SoC=${quad.s.batterySoC.toFixed(3)}`);
    // it keeps falling through the old ~14.6 V plateau…
    expect(vLater).toBeLessThan(vMid - 0.3);
    // …to genuinely dead (≤2.2 V/cell), where thrust can no longer hover
    expect(vDead).toBeLessThan(2.2 * 6);
    const weight = defaultParams.mass * defaultParams.gravity;
    const totalThrust = [0, 1, 2, 3].reduce((a, i) => a + quad.out.thrust[i], 0);
    expect(totalThrust).toBeLessThan(weight);
  });

  it('instant ohmic sag of a fresh pack matches real IR math (~2 V per 100 A)', () => {
    const quad = makeQuad();
    quad.s.batteryCurrentLp = 100; // force known smoothed current
    quad.s.batteryVrc1 = quad.s.batteryVrc2 = 0;
    const vOC = 4.2 * 6;
    quad.step([0, 0, 0, 0], DT);
    const sag = vOC - quad.s.batteryVterm;
    // 6 × 2 mΩ + 8 mΩ wiring = 20 mΩ → 2.0 V at 100 A
    expect(sag).toBeGreaterThan(1.5);
    expect(sag).toBeLessThan(2.6);
  });
});

describe('selectable infinite battery modes', () => {
  it('ideal mode supplies unlimited current at full voltage without charge loss or sag', () => {
    const quad = makeQuad();
    quad.setBatteryMode('ideal');
    const fullV = defaultParams.cellVoltageFull * defaultParams.batteryCells;
    run(quad, 1, 30);
    expect(quad.s.batteryCurrentLp).toBeGreaterThan(100);
    expect(quad.s.batteryVterm).toBeCloseTo(fullV, 8);
    expect(quad.s.batterySoC).toBe(1);
    expect(quad.s.batteryVrc1).toBe(0);
    expect(quad.s.batteryVrc2).toBe(0);
  });

  it('lap-two mode has infinite capacity but keeps load droop and recovery', () => {
    const quad = makeQuad();
    quad.setBatteryMode('lap-two');
    const restingV = quad.s.batteryVterm;
    const shortPull = run(quad, 1, 0.4).endV;
    const longPull = run(quad, 1, 4.6).endV;
    run(quad, 0.25, 2);
    const recoveredV = quad.s.batteryVterm;

    // A quick hit stays above Betaflight's ~3.5 V/cell warning band, while
    // sustained static WOT can dip into it; backing off rebounds clearly.
    expect(shortPull).toBeGreaterThan(3.5 * defaultParams.batteryCells);
    expect(longPull).toBeLessThan(3.5 * defaultParams.batteryCells);
    expect(longPull).toBeGreaterThan(3.1 * defaultParams.batteryCells);
    expect(recoveredV).toBeGreaterThan(longPull + 1);
    expect(recoveredV).toBeLessThan(restingV);
    expect(quad.s.batterySoC).toBe(LAP_TWO_BATTERY_SOC);
  });

  it('reset restores the selected infinite pack instead of reverting modes', () => {
    const quad = makeQuad();
    quad.setBatteryMode('lap-two');
    run(quad, 1, 2);
    quad.reset(500);
    expect(quad.activeBatteryMode).toBe('lap-two');
    expect(quad.s.batterySoC).toBe(LAP_TWO_BATTERY_SOC);
    expect(quad.s.batteryVrc1).toBe(0);
    expect(quad.s.batteryVrc2).toBe(0);
  });
});
