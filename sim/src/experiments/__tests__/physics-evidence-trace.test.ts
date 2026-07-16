import { describe, expect, it } from 'vitest';
import {
  PHYSICS_EVIDENCE_CHANNELS, PhysicsEvidenceTraceRecorder, encodePhysicsEvidenceTrace,
} from '../physics-evidence-trace';

function sample(timeS: number) {
  return {
    timeS,
    gyroInput: [1, 2, 3], gyroPrefilter: [4, 5, 6], gyroPostfilter: [7, 8, 9],
    analyticVibration: [10, 11, 12], motorCommand: [0.1, 0.2, 0.3, 0.4],
    motorRpm: [100, 200, 300, 400], phaseCurrentA: [1, 2, 3, 4],
    phaseCurrentClamped: [0, 1, 0, 1], propwashLevel: 0.5,
    propwashTorqueNm: [0.01, 0.02, 0], propwashThrustN: 0.4,
  };
}

describe('PhysicsEvidenceTraceRecorder', () => {
  it('bounds duration and preserves synchronized channel rows', () => {
    const recorder = new PhysicsEvidenceTraceRecorder(1_000, 2);
    expect(recorder.record(sample(0))).toBe(true);
    expect(recorder.record(sample(0.001))).toBe(true);
    expect(recorder.record(sample(0.002))).toBe(false);
    const trace = recorder.finish();
    expect(trace.sampleCount).toBe(2);
    expect(trace.samples).toHaveLength(2 * PHYSICS_EVIDENCE_CHANNELS.length);
    expect(trace.samples[PHYSICS_EVIDENCE_CHANNELS.length]).toBeCloseTo(0.001);
    expect(trace.unavailableChannels.pidOutput).toContain('does not expose');
  });

  it('encodes float data compactly and losslessly', () => {
    const recorder = new PhysicsEvidenceTraceRecorder(1_000, 1);
    recorder.record(sample(0));
    const trace = recorder.finish();
    const encoded = encodePhysicsEvidenceTrace(trace);
    const bytes = Uint8Array.from(atob(encoded.dataBase64), (character) => character.charCodeAt(0));
    const decoded = new Float32Array(bytes.buffer);
    expect(encoded.byteLength).toBe(trace.samples.byteLength);
    expect([...decoded]).toEqual([...trace.samples]);
  });
});
