/**
 * Input: gamepad (Gamepad API, polled on the main thread per SPEC) with a
 * configurable axis mapping, plus a keyboard fallback so the sim is testable
 * without hardware. Writes raw 1000..2000 RC channels into the SAB seqlock.
 *
 * Channel order (AETR + AUX): 0 roll, 1 pitch, 2 throttle, 3 yaw, 4 AUX1(arm).
 *
 * RC radios in joystick mode (EdgeTX/OpenTX — RadioMaster, Jumper, …) present
 * their channels as axes in radio channel order: with a standard AETR model,
 * axes 0..3 = roll, pitch, throttle, yaw, and switches appear as MORE AXES
 * (CH5+ → axis 4+), not buttons. Game pads (Xbox layout) use 0/1 = left stick,
 * 2/3 = right stick. Both defaults are provided; everything is remappable.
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
  /** Arm from a gamepad button… */
  armButton: number;
  /** …or from an axis crossing +0.5 (radio switch on CH5+). -1 = disabled. */
  armAxis: number;
}

/** Xbox-style dual-stick pad, Mode 2. */
export const xboxMapping: GamepadMapping = {
  yaw: { axis: 0, invert: false }, // left stick X
  throttle: { axis: 1, invert: true }, // left stick Y (up = +)
  roll: { axis: 2, invert: false }, // right stick X
  pitch: { axis: 3, invert: true },
  armButton: 0,
  armAxis: -1,
};

/** EdgeTX/OpenTX joystick mode with an AETR model: axes 0..3 = A,E,T,R. */
export const radioMapping: GamepadMapping = {
  roll: { axis: 0, invert: false },
  pitch: { axis: 1, invert: true },
  throttle: { axis: 2, invert: false },
  yaw: { axis: 3, invert: false },
  armButton: 0,
  armAxis: 4, // CH5 — put your arm switch there on the radio
};

const LS_KEY = 'fpvsim-gamepad-mapping-v2';
const RADIO_ID_RE = /edgetx|opentx|radiomaster|boxer|tx16|tx12|zorro|pocket|jumper|frsky|taranis|betafpv/i;

export class InputManager {
  private writer: SeqlockWriter;
  private channels = new Float32Array(RC_CHANNELS);
  mapping: GamepadMapping;
  /** 'default' until the user saves or a radio is auto-detected. */
  private mappingSource: 'default' | 'radio-auto' | 'saved' = 'default';
  /** true once any gamepad input was seen; keyboard is fallback until then */
  gamepadActive = false;
  /** live info for the panel */
  gamepadId: string | null = null;
  gamepadAxes: number[] = [];
  gamepadButtons: boolean[] = [];
  armed = false;
  onReset: (() => void) | null = null;
  onArmToggle: ((armed: boolean) => void) | null = null;
  onStatus: ((text: string) => void) | null = null;

  // keyboard state
  private keys = new Set<string>();
  private kbThrottle = 0; // 0..1, sticky (increment/decrement)
  private prevArmPressed = false;
  private prevArmAxisHigh = false;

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
    if (saved) {
      this.mapping = { ...xboxMapping, ...saved };
      this.mappingSource = 'saved';
    } else {
      this.mapping = structuredClone(xboxMapping);
    }

    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.repeat) return;
      this.keys.add(e.code);
      if (e.code === 'KeyR') this.onReset?.();
      if (e.code === 'Enter') this.toggleArm();
    });
    window.addEventListener('keyup', (e: KeyboardEvent) => this.keys.delete(e.code));
    window.addEventListener('gamepadconnected', (e: GamepadEvent) => {
      this.onStatus?.(`gamepad connected: ${e.gamepad.id} (${e.gamepad.axes.length} axes)`);
    });
  }

  saveMapping(): void {
    this.mappingSource = 'saved';
    localStorage.setItem(LS_KEY, JSON.stringify(this.mapping));
  }

  applyPreset(preset: 'radio' | 'xbox'): void {
    this.mapping = structuredClone(preset === 'radio' ? radioMapping : xboxMapping);
    this.saveMapping();
  }

  toggleArm(): void {
    this.armed = !this.armed;
    this.onArmToggle?.(this.armed);
  }

  private setArm(on: boolean): void {
    if (this.armed !== on) {
      this.armed = on;
      this.onArmToggle?.(on);
    }
  }

  private readAxis(gp: Gamepad, m: AxisMap): number {
    let v = gp.axes[m.axis] ?? 0;
    if (m.invert) v = -v;
    if (Math.abs(v) < 0.03) v = 0; // small deadzone against drift
    return Math.max(-1, Math.min(1, v));
  }

  /** Poll inputs and publish RC channels. Call once per rAF. */
  update(dtS: number): void {
    // Pick the most plausible device: an RC radio by name beats anything,
    // then any device showing stick/button activity, then the first found.
    // (Keyboards/dongles sometimes enumerate as phantom gamepads and would
    // otherwise mask the real one.)
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    let active: Gamepad | null = null;
    let first: Gamepad | null = null;
    for (const p of pads) {
      if (!p || !p.connected) continue;
      first ??= p;
      if (!gp && RADIO_ID_RE.test(p.id)) gp = p;
      if (!active && (p.axes.some((a) => Math.abs(a) > 0.08) || p.buttons.some((b) => b.pressed))) {
        active = p;
      }
    }
    gp ??= active ?? first;

    // live panel info
    if (gp) {
      this.gamepadId = gp.id;
      this.gamepadAxes = gp.axes.slice(0, 8) as number[];
      this.gamepadButtons = gp.buttons.slice(0, 8).map((b) => b.pressed);
    } else {
      this.gamepadId = null;
      this.gamepadAxes = [];
      this.gamepadButtons = [];
    }

    let roll = 0;
    let pitch = 0;
    let yaw = 0;
    let thr = this.kbThrottle;

    if (gp && !this.gamepadActive &&
        (gp.axes.some((a) => Math.abs(a) > 0.08) || gp.buttons.some((b) => b.pressed))) {
      this.gamepadActive = true;
      // first sight of a radio-like device with untouched defaults → AETR
      if (this.mappingSource === 'default' && RADIO_ID_RE.test(gp.id)) {
        this.mapping = structuredClone(radioMapping);
        this.mappingSource = 'radio-auto';
        this.onStatus?.('RC radio detected — AETR mapping applied (check panel: `)');
      }
    }

    if (gp && this.gamepadActive) {
      roll = this.readAxis(gp, this.mapping.roll);
      pitch = this.readAxis(gp, this.mapping.pitch);
      yaw = this.readAxis(gp, this.mapping.yaw);
      thr = (this.readAxis(gp, this.mapping.throttle) + 1) / 2;

      const armPressed = gp.buttons[this.mapping.armButton]?.pressed ?? false;
      if (armPressed && !this.prevArmPressed) this.toggleArm();
      this.prevArmPressed = armPressed;

      // arm switch on an axis (radio): follow the switch, not a toggle
      if (this.mapping.armAxis >= 0 && this.mapping.armAxis < gp.axes.length) {
        const high = (gp.axes[this.mapping.armAxis] ?? -1) > 0.5;
        if (high !== this.prevArmAxisHigh) this.setArm(high);
        this.prevArmAxisHigh = high;
      }
    } else {
      // keyboard: arrows = roll/pitch, A/D = yaw, W/S = throttle
      const rate = 1.0;
      if (this.keys.has('ArrowLeft')) roll = -rate;
      if (this.keys.has('ArrowRight')) roll = rate;
      if (this.keys.has('ArrowUp')) pitch = rate; // stick forward = nose down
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
