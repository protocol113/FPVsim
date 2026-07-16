/**
 * Flight signatures: reduce decoded Blackbox frames to a ~1 KB set of
 * physically meaningful numbers an LLM strategist can actually reason about
 * (oscillation frequency and amplitude, tracking error, sag, saturation,
 * punch response) instead of megabytes of raw samples.
 *
 * All angular signals are deg/s (the virtual FC logs gyro_scale = 1.0, so
 * gyroADC and setpoint share units). Motors are normalized 0..1 across the
 * DSHOT output range; volts and amps are SI.
 */

export interface SignatureSegment {
  sampleHz: number;
  /** Per-axis gyro (roll, pitch, yaw), deg/s. */
  gyro: [Float64Array, Float64Array, Float64Array];
  /** Per-axis setpoint (roll, pitch, yaw), deg/s. */
  setpoint: [Float64Array, Float64Array, Float64Array];
  /** Mean of the four motor outputs, normalized 0..1. */
  throttle: Float64Array;
  /** Max single motor output, normalized 0..1. */
  motorTop: Float64Array;
  vbatV: Float64Array;
  ampsA: Float64Array;
}

export interface OscillationBand {
  /** Strongest single-frequency component found in any window. */
  hz: number;
  ampDegS: number;
  /** Throttle (0..1) of the window where it peaked. */
  atThrottle: number;
}

export interface AxisSignature {
  /** RMS of gyro − setpoint, split by throttle regime. */
  errRmsLowThr: number;
  errRmsHighThr: number;
  /** Dominant sustained oscillation of the error signal by band. */
  lurch2to10Hz: OscillationBand | null;
  mid10to30Hz: OscillationBand | null;
  buzz30to90Hz: OscillationBand | null;
}

export interface PunchEvent {
  atS: number;
  fromThrottle: number;
  toThrottle: number;
  /** Time for mean motor output to cover 63% of the commanded jump. */
  motorRise63Ms: number;
  vSagV: number;
  peakA: number;
}

export interface LabFlightSignature {
  version: 1;
  samples: number;
  durationS: number;
  sampleHz: number;
  throttle: { mean: number; timeAbove65Pct: number; timeAbove95Pct: number };
  /** Fraction of high-throttle samples with any motor pinned (≥ 0.98). */
  motorSaturationPct: number;
  axes: { roll: AxisSignature; pitch: AxisSignature; yaw: AxisSignature };
  battery: { restV: number; minV: number; sagV: number; endV: number; meanA: number; peakA: number };
  punches: PunchEvent[];
}

const HIGH_THROTTLE = 0.65;
const WINDOW_S = 1;

/** Amplitude of one frequency component (Goertzel-style single-bin DFT). */
export function toneAmplitude(signal: ArrayLike<number>, hz: number, sampleHz: number): number {
  const n = signal.length;
  if (n < 8) return 0;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += signal[i];
  mean /= n;
  let re = 0;
  let im = 0;
  const step = (2 * Math.PI * hz) / sampleHz;
  for (let i = 0; i < n; i += 1) {
    const v = signal[i] - mean;
    re += v * Math.cos(step * i);
    im += v * Math.sin(step * i);
  }
  return (2 * Math.hypot(re, im)) / n;
}

function dominantTone(
  signal: ArrayLike<number>, sampleHz: number, lowHz: number, highHz: number,
): { hz: number; amp: number } {
  let best = { hz: 0, amp: 0 };
  const top = Math.min(highHz, sampleHz / 2 - 1);
  for (let hz = lowHz; hz <= top; hz += 0.5) {
    const amp = toneAmplitude(signal, hz, sampleHz);
    if (amp > best.amp) best = { hz, amp };
  }
  return best;
}

function rms(values: number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value * value;
  return Math.sqrt(sum / values.length);
}

const round = (value: number, digits = 1): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

interface BandTracker {
  low: number;
  high: number;
  best: OscillationBand | null;
  previous: { hz: number; amp: number; throttle: number } | null;
}

function scanAxisWindows(
  segments: SignatureSegment[],
  axis: number,
): { bands: BandTracker[]; errLow: number[]; errHigh: number[] } {
  const bands: BandTracker[] = [
    { low: 2, high: 10, best: null, previous: null },
    { low: 10, high: 30, best: null, previous: null },
    { low: 30, high: 90, best: null, previous: null },
  ];
  const errLow: number[] = [];
  const errHigh: number[] = [];
  for (const segment of segments) {
    const window = Math.round(segment.sampleHz * WINDOW_S);
    const n = segment.gyro[axis].length;
    for (let i = 0; i < n; i += 1) {
      const err = segment.gyro[axis][i] - segment.setpoint[axis][i];
      (segment.throttle[i] >= HIGH_THROTTLE ? errHigh : errLow).push(err);
    }
    for (let start = 0; start + window <= n; start += window) {
      const err = new Float64Array(window);
      let throttleSum = 0;
      for (let i = 0; i < window; i += 1) {
        err[i] = segment.gyro[axis][start + i] - segment.setpoint[axis][start + i];
        throttleSum += segment.throttle[start + i];
      }
      const throttle = throttleSum / window;
      for (const band of bands) {
        const tone = dominantTone(err, segment.sampleHz, band.low, band.high);
        // A single flip or crash looks like one low-frequency "cycle" in an
        // isolated window; a real oscillation persists. Only count a tone that
        // dominates two consecutive windows at roughly the same frequency, and
        // score it by the weaker of the two (conservative amplitude).
        const previous = band.previous;
        if (previous && Math.abs(tone.hz - previous.hz) <= Math.max(1, 0.2 * previous.hz)) {
          const sustained = Math.min(tone.amp, previous.amp);
          if (sustained > (band.best?.ampDegS ?? 0)) {
            band.best = {
              hz: round((tone.hz + previous.hz) / 2),
              ampDegS: round(sustained),
              atThrottle: round((throttle + previous.throttle) / 2, 2),
            };
          }
        }
        band.previous = { hz: tone.hz, amp: tone.amp, throttle };
      }
    }
    for (const band of bands) band.previous = null; // never pair across segments
  }
  return { bands, errLow, errHigh };
}

/** Suppress trivia: an "oscillation" under 3 deg/s is sensor noise, not feel. */
function significant(band: OscillationBand | null): OscillationBand | null {
  return band && band.ampDegS >= 3 ? band : null;
}

function axisSignature(segments: SignatureSegment[], axis: number): AxisSignature {
  const { bands, errLow, errHigh } = scanAxisWindows(segments, axis);
  return {
    errRmsLowThr: round(rms(errLow)),
    errRmsHighThr: round(rms(errHigh)),
    lurch2to10Hz: significant(bands[0].best),
    mid10to30Hz: significant(bands[1].best),
    buzz30to90Hz: significant(bands[2].best),
  };
}

function findPunches(segments: SignatureSegment[]): PunchEvent[] {
  const punches: PunchEvent[] = [];
  let offsetS = 0;
  for (const segment of segments) {
    const hz = segment.sampleHz;
    const jumpFrames = Math.round(hz * 0.05);
    const n = segment.throttle.length;
    let cooldownUntil = 0;
    for (let i = jumpFrames; i < n; i += 1) {
      const from = segment.throttle[i - jumpFrames];
      let to = segment.throttle[i];
      if (i < cooldownUntil || to - from < 0.35 || to < 0.8) continue;
      // The detector fires partway up the ramp; the punch's real target is the
      // peak reached shortly after.
      for (let j = i; j < Math.min(n, i + Math.round(hz * 0.3)); j += 1) {
        if (segment.throttle[j] > to) to = segment.throttle[j];
      }
      const target = from + (to - from) * 0.63;
      let rise = 0;
      for (let j = i - jumpFrames; j < Math.min(n, i + hz); j += 1) {
        if (segment.throttle[j] >= target) { rise = (j - (i - jumpFrames)) / hz; break; }
      }
      let minV = Infinity;
      let peakA = 0;
      let restV = segment.vbatV[Math.max(0, i - jumpFrames - Math.round(hz * 0.1))];
      for (let j = i; j < Math.min(n, i + hz); j += 1) {
        if (segment.vbatV[j] < minV) minV = segment.vbatV[j];
        if (segment.ampsA[j] > peakA) peakA = segment.ampsA[j];
      }
      punches.push({
        atS: round(offsetS + i / hz),
        fromThrottle: round(from, 2),
        toThrottle: round(to, 2),
        motorRise63Ms: round(rise * 1000, 0),
        vSagV: round(Math.max(0, restV - minV), 2),
        peakA: round(peakA),
      });
      cooldownUntil = i + hz; // one punch per second max
    }
    offsetS += n / hz;
  }
  return punches.sort((a, b) => (b.toThrottle - b.fromThrottle) - (a.toThrottle - a.fromThrottle)).slice(0, 3);
}

export function computeFlightSignature(segments: SignatureSegment[]): LabFlightSignature | null {
  const total = segments.reduce((sum, segment) => sum + segment.throttle.length, 0);
  if (!segments.length || total < 64) return null;
  const sampleHz = segments[0].sampleHz;

  let throttleSum = 0;
  let above65 = 0;
  let above95 = 0;
  let saturated = 0;
  let highSamples = 0;
  let vRest = 0;
  let vMin = Infinity;
  let ampSum = 0;
  let ampPeak = 0;
  for (const segment of segments) {
    for (let i = 0; i < segment.throttle.length; i += 1) {
      const throttle = segment.throttle[i];
      throttleSum += throttle;
      if (throttle >= 0.65) above65 += 1;
      if (throttle >= 0.95) above95 += 1;
      if (throttle >= HIGH_THROTTLE) {
        highSamples += 1;
        if (segment.motorTop[i] >= 0.98) saturated += 1;
      }
      const v = segment.vbatV[i];
      if (v > vRest) vRest = v;
      if (v > 0 && v < vMin) vMin = v;
      ampSum += segment.ampsA[i];
      if (segment.ampsA[i] > ampPeak) ampPeak = segment.ampsA[i];
    }
  }
  const last = segments[segments.length - 1];
  const endV = last.vbatV[last.vbatV.length - 1] ?? 0;

  return {
    version: 1,
    samples: total,
    durationS: round(total / sampleHz),
    sampleHz: Math.round(sampleHz),
    throttle: {
      mean: round(throttleSum / total, 2),
      timeAbove65Pct: round((100 * above65) / total),
      timeAbove95Pct: round((100 * above95) / total),
    },
    motorSaturationPct: highSamples ? round((100 * saturated) / highSamples) : 0,
    axes: {
      roll: axisSignature(segments, 0),
      pitch: axisSignature(segments, 1),
      yaw: axisSignature(segments, 2),
    },
    battery: {
      restV: round(vRest, 2),
      minV: round(vMin === Infinity ? 0 : vMin, 2),
      sagV: round(vMin === Infinity ? 0 : Math.max(0, vRest - vMin), 2),
      endV: round(endV, 2),
      meanA: round(ampSum / total),
      peakA: round(ampPeak),
    },
    punches: findPunches(segments),
  };
}
