export const PHYSICS_EVIDENCE_CHANNELS = [
  'time_s',
  'gyro_input_roll_rad_s', 'gyro_input_pitch_rad_s', 'gyro_input_yaw_rad_s',
  'gyro_prefilter_roll', 'gyro_prefilter_pitch', 'gyro_prefilter_yaw',
  'gyro_postfilter_roll', 'gyro_postfilter_pitch', 'gyro_postfilter_yaw',
  'analytic_vibration_roll_rad_s', 'analytic_vibration_pitch_rad_s', 'analytic_vibration_yaw_rad_s',
  'motor_command_1', 'motor_command_2', 'motor_command_3', 'motor_command_4',
  'motor_rpm_1', 'motor_rpm_2', 'motor_rpm_3', 'motor_rpm_4',
  'phase_current_a_1', 'phase_current_a_2', 'phase_current_a_3', 'phase_current_a_4',
  'phase_current_clamped_1', 'phase_current_clamped_2',
  'phase_current_clamped_3', 'phase_current_clamped_4',
  'propwash_level',
  'propwash_torque_roll_nm', 'propwash_torque_pitch_nm', 'propwash_torque_yaw_nm',
  'propwash_thrust_n',
] as const;

export interface PhysicsEvidenceSample {
  timeS: number;
  gyroInput: ArrayLike<number>;
  gyroPrefilter: ArrayLike<number>;
  gyroPostfilter: ArrayLike<number>;
  analyticVibration: ArrayLike<number>;
  motorCommand: ArrayLike<number>;
  motorRpm: ArrayLike<number>;
  phaseCurrentA: ArrayLike<number>;
  phaseCurrentClamped: ArrayLike<number>;
  propwashLevel: number;
  propwashTorqueNm: ArrayLike<number>;
  propwashThrustN: number;
}

export interface PhysicsEvidenceTrace {
  version: 1;
  sampleRateHz: number;
  sampleCount: number;
  channels: readonly string[];
  encoding: 'float32-interleaved';
  samples: Float32Array;
  unavailableChannels: Record<string, string>;
}

/** Fixed-size, allocation-bounded trace recorder used in the simulation worker. */
export class PhysicsEvidenceTraceRecorder {
  private readonly samples: Float32Array;
  private count = 0;

  constructor(
    readonly sampleRateHz = 1_000,
    readonly durationMs = 10_000,
  ) {
    const sampleCapacity = Math.max(1, Math.ceil(sampleRateHz * durationMs / 1_000));
    this.samples = new Float32Array(sampleCapacity * PHYSICS_EVIDENCE_CHANNELS.length);
  }

  get complete(): boolean { return this.count * PHYSICS_EVIDENCE_CHANNELS.length >= this.samples.length; }

  record(sample: PhysicsEvidenceSample): boolean {
    if (this.complete) return false;
    const values = [
      sample.timeS,
      ...Array.from(sample.gyroInput), ...Array.from(sample.gyroPrefilter),
      ...Array.from(sample.gyroPostfilter), ...Array.from(sample.analyticVibration),
      ...Array.from(sample.motorCommand), ...Array.from(sample.motorRpm),
      ...Array.from(sample.phaseCurrentA), ...Array.from(sample.phaseCurrentClamped),
      sample.propwashLevel, ...Array.from(sample.propwashTorqueNm), sample.propwashThrustN,
    ];
    if (values.length !== PHYSICS_EVIDENCE_CHANNELS.length) {
      throw new Error(`evidence sample has ${values.length} values; expected ${PHYSICS_EVIDENCE_CHANNELS.length}`);
    }
    this.samples.set(values, this.count * PHYSICS_EVIDENCE_CHANNELS.length);
    this.count++;
    return true;
  }

  finish(): PhysicsEvidenceTrace {
    return {
      version: 1,
      sampleRateHz: this.sampleRateHz,
      sampleCount: this.count,
      channels: PHYSICS_EVIDENCE_CHANNELS,
      encoding: 'float32-interleaved',
      samples: this.samples.slice(0, this.count * PHYSICS_EVIDENCE_CHANNELS.length),
      unavailableChannels: {
        pidOutput: 'The pinned Betaflight WASM bridge does not expose axis PID terms; motor_command is recorded as the downstream controller output.',
      },
    };
  }
}

export interface EncodedPhysicsEvidenceTrace extends Omit<PhysicsEvidenceTrace, 'samples'> {
  dataBase64: string;
  byteLength: number;
}

/** Losslessly packs the trace for JSON journals without millions of number tokens. */
export function encodePhysicsEvidenceTrace(trace: PhysicsEvidenceTrace): EncodedPhysicsEvidenceTrace {
  const bytes = new Uint8Array(trace.samples.buffer, trace.samples.byteOffset, trace.samples.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return {
    version: trace.version,
    sampleRateHz: trace.sampleRateHz,
    sampleCount: trace.sampleCount,
    channels: trace.channels,
    encoding: trace.encoding,
    unavailableChannels: trace.unavailableChannels,
    dataBase64: btoa(binary),
    byteLength: bytes.byteLength,
  };
}
