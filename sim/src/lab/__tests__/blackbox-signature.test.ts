import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeFlightSignature, toneAmplitude, type SignatureSegment,
} from '../blackbox-signature';
import { readJsonlIndex, spansToLogWindows } from '../../../lab-blackbox';

const HZ = 1000;

function segment(
  seconds: number,
  build: (i: number, t: number) => {
    rollErr?: number; throttle?: number; vbat?: number; amps?: number; motorTop?: number;
  },
): SignatureSegment {
  const n = seconds * HZ;
  const make = () => new Float64Array(n);
  const out: SignatureSegment = {
    sampleHz: HZ,
    gyro: [make(), make(), make()],
    setpoint: [make(), make(), make()],
    throttle: make(),
    motorTop: make(),
    vbatV: make(),
    ampsA: make(),
  };
  for (let i = 0; i < n; i += 1) {
    const t = i / HZ;
    const values = build(i, t);
    // Constant stick input on roll: setpoint 100, gyro tracks + injected error.
    out.setpoint[0][i] = 100;
    out.gyro[0][i] = 100 + (values.rollErr ?? 0);
    out.throttle[i] = values.throttle ?? 0.8;
    out.motorTop[i] = values.motorTop ?? (values.throttle ?? 0.8) + 0.05;
    out.vbatV[i] = values.vbat ?? 25;
    out.ampsA[i] = values.amps ?? 10;
  }
  return out;
}

describe('toneAmplitude', () => {
  it('recovers the amplitude of a pure tone and rejects other bins', () => {
    const n = 2000;
    const signal = Array.from({ length: n }, (_, i) => 40 * Math.sin((2 * Math.PI * 8 * i) / HZ));
    expect(toneAmplitude(signal, 8, HZ)).toBeCloseTo(40, 0);
    expect(toneAmplitude(signal, 30, HZ)).toBeLessThan(2);
  });
});

describe('computeFlightSignature', () => {
  it('finds a high-throttle lurch with correct frequency, amplitude, and regime', () => {
    const wobble = segment(4, (_i, t) => ({
      rollErr: 40 * Math.sin(2 * Math.PI * 8 * t),
      throttle: 0.85,
    }));
    const signature = computeFlightSignature([wobble])!;
    expect(signature.axes.roll.lurch2to10Hz?.hz).toBeCloseTo(8, 0);
    expect(signature.axes.roll.lurch2to10Hz?.ampDegS).toBeGreaterThan(35);
    expect(signature.axes.roll.lurch2to10Hz?.atThrottle).toBeCloseTo(0.85, 1);
    expect(signature.axes.roll.errRmsHighThr).toBeGreaterThan(25); // 40/√2 ≈ 28
    expect(signature.axes.roll.buzz30to90Hz).toBeNull();
    // Pitch got no injected error → clean axis.
    expect(signature.axes.pitch.errRmsHighThr).toBeLessThan(1);
    expect(signature.axes.pitch.lurch2to10Hz).toBeNull();
  });

  it('separates buzz from lurch by band', () => {
    const buzz = segment(3, (_i, t) => ({ rollErr: 12 * Math.sin(2 * Math.PI * 55 * t) }));
    const signature = computeFlightSignature([buzz])!;
    expect(signature.axes.roll.buzz30to90Hz?.hz).toBeCloseTo(55, 0);
    expect(signature.axes.roll.lurch2to10Hz).toBeNull();
  });

  it('reports sag, saturation, and throttle regime shares', () => {
    const flight = segment(4, (_i, t) => ({
      throttle: t < 2 ? 0.3 : 0.97,
      motorTop: t < 2 ? 0.35 : 1,
      vbat: t < 2 ? 25.2 : 23.9,
      amps: t < 2 ? 5 : 80,
    }));
    const signature = computeFlightSignature([flight])!;
    expect(signature.battery.sagV).toBeCloseTo(1.3, 1);
    expect(signature.battery.peakA).toBe(80);
    expect(signature.motorSaturationPct).toBeGreaterThan(95);
    expect(signature.throttle.timeAbove95Pct).toBeCloseTo(50, 0);
  });

  it('detects a punch with rise time and sag', () => {
    const punch = segment(4, (_i, t) => {
      const throttle = t < 2 ? 0.25 : Math.min(0.98, 0.25 + (t - 2) * 12); // ~60 ms ramp
      return { throttle, vbat: throttle > 0.5 ? 24.1 : 25.2, amps: throttle > 0.5 ? 90 : 6 };
    });
    const signature = computeFlightSignature([punch])!;
    expect(signature.punches.length).toBeGreaterThan(0);
    const event = signature.punches[0];
    expect(event.toThrottle).toBeGreaterThan(0.9);
    expect(event.motorRise63Ms).toBeGreaterThan(10);
    expect(event.motorRise63Ms).toBeLessThan(200);
    expect(event.vSagV).toBeCloseTo(1.1, 1);
    expect(event.peakA).toBe(90);
  });

  it('returns null for empty or tiny input', () => {
    expect(computeFlightSignature([])).toBeNull();
  });
});

describe('blackbox attribution', () => {
  it('maps wall-clock side spans onto merged log-time windows via the jsonl index', () => {
    const base = Date.parse('2026-07-16T20:00:00.000Z');
    const lines = Array.from({ length: 8 }, (_, chunk) => JSON.stringify({
      at: new Date(base + (chunk + 1) * 250).toISOString(),
      offset: chunk * 1000,
      bytes: 1000,
      summary: {
        frames: 500,
        firstTimeUs: 1_000_000 + chunk * 250_000,
        lastTimeUs: 1_000_000 + (chunk + 1) * 250_000,
      },
    })).join('\n');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bbl-')), 'index.jsonl');
    fs.writeFileSync(file, lines);
    const chunks = readJsonlIndex(file);
    expect(chunks).toHaveLength(8);

    // Side A flew during chunks 2-4 (wall 500ms..1250ms after base).
    const windows = spansToLogWindows(chunks, [{
      from: new Date(base + 500).toISOString(),
      to: new Date(base + 1250).toISOString(),
    }]);
    expect(windows).toHaveLength(1); // merged into one contiguous window
    expect(windows[0].startUs).toBeLessThanOrEqual(1_500_000);
    expect(windows[0].endUs).toBeGreaterThanOrEqual(2_250_000);

    // A span with no overlap maps to nothing.
    expect(spansToLogWindows(chunks, [{
      from: new Date(base + 60_000).toISOString(),
      to: new Date(base + 61_000).toISOString(),
    }])).toHaveLength(0);
  });
});
