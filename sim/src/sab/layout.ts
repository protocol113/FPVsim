/**
 * SharedArrayBuffer layout — the single source of truth for every offset.
 *
 * All cross-thread state exchange goes through one SAB, divided into fixed
 * regions. Multi-word payloads are guarded by a seqlock (seqlock.ts, word 0
 * of the region, payload at +8). Single int32 flags use plain Atomics.
 *
 * Regions (offsets in BYTES, 8-byte aligned):
 *   [0..64)      CONTROL    — int32 flags/counters (Atomics only)
 *   [64..192)    RC_INPUT   — seqlock + f32[16] channels (main → worker),
 *                             raw 1000..2000, AETR + AUX order
 *   [192..448)   FC_OUT     — reserved (motor outputs live in TELEMETRY)
 *   [448..1216)  POSE       — seqlock + f64[24] pose snapshot (worker → main)
 *   [1216..2240) TELEMETRY  — seqlock + f32[32] (worker → main, ~20 Hz)
 *   [2240..2752) OSD        — seqlock + u32 frame counter + u8[480] char grid
 *                             (worker → main, on change only; 30×16 MAX7456
 *                             layout drawn by the real Betaflight osd.c)
 *
 * Writer: Atomics.store(seq, odd) → write payload → Atomics.store(seq, even).
 * Readers retry on odd/changed seq. No Atomics.wait on the main thread.
 */

export const SAB_SIZE = 4096;

// ---- CONTROL region: int32 indices (Int32Array view at offset 0) ----
export const CTRL_I32 = {
  /** 1 while the sim loop should run; 0 requests worker shutdown. */
  RUN: 0,
  /** Physics steps executed (wraps). */
  PHYS_STEP_COUNT: 1,
  /** SITL scheduler ticks executed (wraps). */
  FC_STEP_COUNT: 2,
  /** Set to 1 by UI to request physics reset (worker clears). */
  RESET_REQUEST: 3,
  /** 1 when FC is armed (worker-written). */
  ARMED: 4,
  /** 1 after a crash until reset (worker-written). */
  CRASHED: 5,
  /** FC soft reboot count (worker-written). */
  FC_REBOOTS: 6,
} as const;

export const REGION = {
  CONTROL: { byteOffset: 0, byteLength: 64 },
  RC_INPUT: { byteOffset: 64, byteLength: 128 },
  FC_OUT: { byteOffset: 192, byteLength: 256 },
  POSE: { byteOffset: 448, byteLength: 768 },
  TELEMETRY: { byteOffset: 1216, byteLength: 1024 },
  OSD: { byteOffset: 2240, byteLength: 512 },
} as const;

// ---- OSD payload (after the 8-byte seqlock header) ----
// u32[0] = FC frame counter (bumped by firmware on any grid change)
// u32[1] = rows<<8 | cols
// u8[8..8+480) = row-major character grid, MAX7456 char codes, 0x20 blank
export const OSD_COLS = 30;
export const OSD_ROWS_MAX = 16;
export const OSD_GRID_BYTES = OSD_COLS * OSD_ROWS_MAX;

export const RC_CHANNELS = 16;

// ---- POSE payload (f64 indices after the seqlock header) ----
export const POSE_F64 = {
  T_VIRTUAL_US: 0,
  POS_N: 1,
  POS_E: 2,
  POS_D: 3,
  QUAT_W: 4,
  QUAT_X: 5,
  QUAT_Y: 6,
  QUAT_Z: 7,
  VEL_N: 8,
  VEL_E: 9,
  VEL_D: 10,
  OMEGA_X: 11,
  OMEGA_Y: 12,
  OMEGA_Z: 13,
  /** Camera/frame flex relative to the rigid body, body-axis radians. */
  CAMERA_SHAKE_X: 14,
  CAMERA_SHAKE_Y: 15,
  CAMERA_SHAKE_Z: 16,
  LENS_CRACK: 17,
  CAMERA_DEFOCUS: 18,
  LENS_CRACK_UV_X: 19,
  LENS_CRACK_UV_Y: 20,
  LENS_CRACK_PATTERN: 21,
  WORDS: 24,
} as const;

// ---- TELEMETRY payload (f32 indices after the seqlock header) ----
export const TELEM_F32 = {
  PHYS_HZ: 0, // achieved physics rate
  REALTIME_FACTOR: 1, // virtual/wall speed of the sim loop (should be ~1)
  VBAT: 2,
  SOC: 3,
  CURRENT: 4,
  MAH: 5,
  RPM_0: 6,
  RPM_1: 7,
  RPM_2: 8,
  RPM_3: 9,
  MOTOR_0: 10, // normalized FC outputs
  MOTOR_1: 11,
  MOTOR_2: 12,
  MOTOR_3: 13,
  SPEED: 14, // m/s ground speed
  ALTITUDE: 15, // m above ground
  ARMING_FLAGS: 16, // Betaflight armingDisableFlags bits (as float, <2^24)
  FC_VBAT: 17, // Betaflight-filtered voltage, V
  FC_CURRENT: 18, // Betaflight-filtered current, A
  FC_MAH: 19, // Betaflight-integrated consumption
  FC_BATTERY_STATE: 20, // batteryState_e
  WORDS: 32,
} as const;

export function createSAB(): SharedArrayBuffer {
  if (typeof SharedArrayBuffer === 'undefined') {
    throw new Error(
      'SharedArrayBuffer unavailable — page is not crossOriginIsolated. ' +
        'COOP/COEP headers are missing or a proxy stripped them.',
    );
  }
  return new SharedArrayBuffer(SAB_SIZE);
}
