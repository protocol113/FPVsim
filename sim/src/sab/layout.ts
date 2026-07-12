/**
 * SharedArrayBuffer layout — the single source of truth for every offset.
 *
 * All cross-thread state exchange in the sim goes through one SAB, divided
 * into fixed-size regions. Each region that carries multi-word payloads is
 * guarded by a seqlock (see seqlock.ts). Regions that are single int32 flags
 * are accessed with plain Atomics.
 *
 * Layout (all offsets in BYTES, all regions 8-byte aligned):
 *
 *   [0..64)      CONTROL      — int32 flags: run state, counters (Atomics only)
 *   [64..192)    RC_INPUT     — seqlock + 16 float32 channels, written by main
 *                               thread (gamepad/keyboard), read by FC worker
 *   [192..448)   FC_OUT       — seqlock + motor outputs + arming/FC status,
 *                               written by FC side of the sim worker
 *   [448..1216)  POSE         — seqlock + double-buffered pose snapshots
 *                               (position, quaternion, velocity, timestamps),
 *                               written by physics, read by render
 *   [1216..2240) TELEMETRY    — seqlock + loop rates, V_batt, RPM[4], SoC,
 *                               gyro stats, written by physics worker at low
 *                               rate, read by UI
 *
 * Writer pattern (seqlock): Atomics.store(seq, odd) → write payload →
 * Atomics.store(seq, even). Readers retry while seq is odd or changed.
 * No Atomics.wait anywhere on the main thread.
 */

export const SAB_SIZE = 4096;

// ---- CONTROL region: int32 indices (use with Int32Array view) ----
export const CTRL_I32 = {
  /** 1 while the sim loop should run; 0 requests worker shutdown. */
  RUN: 0,
  /** Physics steps executed (wraps; UI reads for loop-rate display). */
  PHYS_STEP_COUNT: 1,
  /** SITL scheduler invocations executed (wraps). */
  FC_STEP_COUNT: 2,
  /** Set to 1 by UI to request re-arm-safe reset (worker clears). */
  RESET_REQUEST: 3,
} as const;

export const REGION = {
  CONTROL: { byteOffset: 0, byteLength: 64 },
  RC_INPUT: { byteOffset: 64, byteLength: 128 },
  FC_OUT: { byteOffset: 192, byteLength: 256 },
  POSE: { byteOffset: 448, byteLength: 768 },
  TELEMETRY: { byteOffset: 1216, byteLength: 1024 },
} as const;

// ---- RC_INPUT payload (float32 words after the seqlock word) ----
export const RC_CHANNELS = 16;

// ---- POSE payload layout (float64 words) ----
// [0] t_virtual_s, [1..3] position NED m, [4..7] quat wxyz,
// [8..10] velocity NED m/s, [11..13] angular velocity body rad/s
export const POSE_F64_WORDS = 14;

export function createSAB(): SharedArrayBuffer {
  if (typeof SharedArrayBuffer === 'undefined') {
    throw new Error(
      'SharedArrayBuffer unavailable — page is not crossOriginIsolated. ' +
        'COOP/COEP headers are missing or a proxy stripped them.',
    );
  }
  return new SharedArrayBuffer(SAB_SIZE);
}
