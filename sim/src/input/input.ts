/**
 * Input: gamepad (Gamepad API, polled on the main thread per SPEC) with a
 * configurable axis mapping, plus a keyboard fallback so the sim is testable
 * without hardware. Writes raw 1000..2000 RC channels into the SAB seqlock.
 *
 * Channel order (AETR + AUX): 0 roll, 1 pitch, 2 throttle, 3 yaw, 4 AUX1(arm).
 */
import { SeqlockWriter } from '../sab/seqlock';
import { RC_CHANNELS } from '../sab/layout';

export interface AxisMap {
  axis: number;
  invert: boolean;
}

export interface GamepadMapping {
  roll: AxisMap;
  pitch: AxisMap;
  throttle: AxisMap;
  yaw: AxisMap;
  armButton: number;
}

/** Mode 2 defaults for a standard dual-stick pad (Xbox layout). */
export const defaultMapping: GamepadMapping = {
  yaw: { axis: 0, invert: false }, // left stick X
  throttle: { axis: 1, invert: true }, // left stick Y (up = +)
  roll: { axis: 2, invert: false }, // right stick X
  pitch: { axis: 3, invert: true }, // right stick Y (up = pitch fwd? no: up = nose down stick push)
  armButton: 0,
};

const LS_KEY = 'fpvsim-gamepad-mapping';

export class InputManager {
  private writer: SeqlockWriter;
  private channels = new Float32Array(RC_CHANNELS);
  mapping: GamepadMapping;
  /** true once any gamepad input was seen; keyboard is fallback until then */
  gamepadActive = false;
  armed = false;
  /** invoked on rising edge of the reset key/button */
  onReset: (() => void) | null = null;
  onArmToggle: ((armed: boolean) => void) | null = null;

  // keyboard state
  private keys = new Set<string>();
  private kbThrottle = 0; // 0..1, sticky (increment/decrement)
  private prevArmPressed = false;

  constructor(writer: SeqlockWriter) {
    this.writer = writer;
    this.channels.fill(1000);
    this.channels[0] = this.channels[1] = this.channels[3] = 1500;
    let saved: GamepadMapping | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(LS_KEY) ?? 'null');
    } catch {
      saved = null;
    }
    this.mapping = saved ?? structuredClone(defaultMapping);

    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.repeat) return;
      this.keys.add(e.code);
      if (e.code === 'KeyR') this.onReset?.();
      if (e.code === 'Enter') this.toggleArm();
    });
    window.addEventListener('keyup', (e: KeyboardEvent) => this.keys.delete(e.code));
  }

  saveMapping(): void {
    localStorage.setItem(LS_KEY, JSON.stringify(this.mapping));
  }

  toggleArm(): void {
    this.armed = !this.armed;
    this.onArmToggle?.(this.armed);
  }

  private readAxis(gp: Gamepad, m: AxisMap): number {
    let v = gp.axes[m.axis] ?? 0;
    if (m.invert) v = -v;
    if (Math.abs(v) < 0.03) v = 0; // small deadzone against drift
    return Math.max(-1, Math.min(1, v));
  }

  /** Poll inputs and publish RC channels. Call once per rAF. */
  update(dtS: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const p of pads) {
      if (p && p.connected) {
        gp = p;
        break;
      }
    }

    let roll = 0;
    let pitch = 0;
    let yaw = 0;
    let thr = this.kbThrottle;

    if (gp && (gp.axes.some((a) => Math.abs(a) > 0.08) || gp.buttons.some((b) => b.pressed))) {
      this.gamepadActive = true;
    }

    if (gp && this.gamepadActive) {
      roll = this.readAxis(gp, this.mapping.roll);
      pitch = this.readAxis(gp, this.mapping.pitch);
      yaw = this.readAxis(gp, this.mapping.yaw);
      thr = (this.readAxis(gp, this.mapping.throttle) + 1) / 2;
      const armPressed = gp.buttons[this.mapping.armButton]?.pressed ?? false;
      if (armPressed && !this.prevArmPressed) this.toggleArm();
      this.prevArmPressed = armPressed;
    } else {
      // keyboard: arrows = roll/pitch, A/D = yaw, W/S = throttle
      const rate = 1.0; // full deflection
      if (this.keys.has('ArrowLeft')) roll = -rate;
      if (this.keys.has('ArrowRight')) roll = rate;
      if (this.keys.has('ArrowUp')) pitch = rate; // nose down / forward
      if (this.keys.has('ArrowDown')) pitch = -rate;
      if (this.keys.has('KeyA')) yaw = -rate;
      if (this.keys.has('KeyD')) yaw = rate;
      const thrRate = 0.8; // full range in 1.25 s
      if (this.keys.has('KeyW')) this.kbThrottle += thrRate * dtS;
      if (this.keys.has('KeyS')) this.kbThrottle -= thrRate * dtS;
      this.kbThrottle = Math.max(0, Math.min(1, this.kbThrottle));
      thr = this.kbThrottle;
    }

    this.channels[0] = 1500 + roll * 500;
    this.channels[1] = 1500 + pitch * 500;
    this.channels[2] = 1000 + thr * 1000;
    this.channels[3] = 1500 + yaw * 500;
    this.channels[4] = this.armed ? 1800 : 1000;

    this.writer.write(() => {
      this.writer.payloadF32.set(this.channels.subarray(0, RC_CHANNELS));
    });
  }

  get throttlePct(): number {
    return (this.channels[2] - 1000) / 10;
  }
}
