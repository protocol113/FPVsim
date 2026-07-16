/**
 * Input: gamepad (Gamepad API, polled on the main thread per SPEC) with
 * per-device calibration profiles, plus a keyboard fallback so the sim is
 * testable without hardware. Writes raw 1000..2000 RC channels into the SAB.
 *
 * Channel order (AETR + AUX): 0 roll, 1 pitch, 2 throttle, 3 yaw, 4 AUX1(arm).
 *
 * A DeviceProfile stores, per flight channel, the axis index and the RAW
 * values seen at full-plus / center / full-minus during calibration — so
 * inversion and gimbal asymmetry fall out of the math with no flags. Profiles
 * persist in localStorage keyed by the gamepad id. Devices without a profile
 * get a preset guess (EdgeTX/OpenTX radios → AETR, everything else → Xbox).
 */
import { SeqlockWriter } from '../sab/seqlock';
import { RC_CHANNELS } from '../sab/layout';
import { mergeProfileStores, pullGamepadProfiles, pushGamepadProfiles } from './profile-sync';

export interface ChannelCal {
  axis: number;
  /** raw axis value at the +1 deflection (right/forward/full-throttle) */
  plus: number;
  /** raw axis value at the -1 deflection */
  minus: number;
  /** raw axis value at stick center (for throttle: unused, full range) */
  center: number;
}

export type ArmCal =
  | { type: 'axis'; axis: number; onRaw: number; offRaw: number }
  | { type: 'button'; button: number; behavior?: 'hold' | 'toggle' }
  | null;

export interface DeviceProfile {
  id: string;
  roll: ChannelCal;
  pitch: ChannelCal;
  throttle: ChannelCal;
  yaw: ChannelCal;
  arm: ArmCal;
  /** optional momentary/toggle switch that triggers a crash reset */
  reset?: ArmCal;
  /** optional switch/button that swaps Physics Lab candidates A and B */
  experiment?: ArmCal;
  calibratedAt: string | null; // null = preset guess, not user-calibrated
}

export interface RawPad {
  index: number;
  id: string;
  axes: number[];
  buttons: boolean[];
}

const PROFILES_KEY = 'fpvsim-gamepad-profiles-v1';
const SELECTED_KEY = 'fpvsim-gamepad-selected-v1';
const RADIO_ID_RE = /edgetx|opentx|elrs|expresslrs|radiomaster|boxer|tx16|tx12|zorro|pocket|jumper|frsky|taranis|betafpv|crsf/i;

const ch = (axis: number, plus = 1, minus = -1, center = 0): ChannelCal => ({
  axis,
  plus,
  minus,
  center,
});

/** EdgeTX/OpenTX joystick with an AETR model: axes 0..3 = A,E,T,R, CH5 = arm. */
export function radioPresetProfile(id: string): DeviceProfile {
  return {
    id,
    roll: ch(0),
    pitch: ch(1, -1, 1), // stick forward reads negative on most HID gimbals
    // EdgeTX/ELRS HID reports the observed low throttle endpoint as +1.
    throttle: ch(2, -1, 1),
    yaw: ch(3),
    arm: { type: 'axis', axis: 4, onRaw: 1, offRaw: -1 },
    calibratedAt: null,
  };
}

/**
 * RadioMaster Boxer: field-measured owner calibration (2026-07-12) baked in
 * as the preset. The generic radio guess reads this gimbal's pitch and
 * throttle inverted, so measured endpoints are the correct default; values
 * are rounded from a real calibration pass. calibratedAt stays null so any
 * user recalibration always outranks this preset in the sync merge.
 */
export function boxerPresetProfile(id: string): DeviceProfile {
  return {
    id,
    roll: { axis: 0, plus: 0.9902, minus: -0.9795, center: -0.0103 },
    pitch: { axis: 1, plus: 0.998, minus: -0.998, center: 0.0034 },
    throttle: { axis: 2, plus: 0.9912, minus: -0.9863, center: -0.0103 },
    yaw: { axis: 3, plus: 1, minus: -1, center: 0.0015 },
    arm: { type: 'axis', axis: 4, onRaw: 1, offRaw: -1 },
    experiment: { type: 'axis', axis: 5, onRaw: 1, offRaw: -1 },
    reset: { type: 'axis', axis: 6, onRaw: 1, offRaw: -1 },
    calibratedAt: null,
  };
}

/** Preset fallback for a device with no stored profile. */
export function presetProfileFor(id: string): DeviceProfile {
  if (/boxer/i.test(id)) return boxerPresetProfile(id);
  return RADIO_ID_RE.test(id) ? radioPresetProfile(id) : xboxPresetProfile(id);
}

/** Xbox-style dual-stick pad, Mode 2. */
export function xboxPresetProfile(id: string): DeviceProfile {
  return {
    id,
    yaw: ch(0),
    throttle: ch(1, -1, 1), // stick up reads negative
    roll: ch(2),
    pitch: ch(3, -1, 1),
    arm: { type: 'button', button: 0, behavior: 'toggle' },
    calibratedAt: null,
  };
}

/** Piecewise-normalize a raw axis value to [-1, 1] via calibration points. */
function normalize(cal: ChannelCal, v: number): number {
  const span = cal.plus - cal.minus;
  if (Math.abs(span) < 1e-6) return 0;
  const t = (v - cal.minus) / span; // 0 at minus, 1 at plus (any inversion)
  const tc = (cal.center - cal.minus) / span;
  let n: number;
  if (tc <= 0.02 || tc >= 0.98) {
    n = t * 2 - 1; // degenerate center (e.g. preset) — linear full range
  } else {
    n = t <= tc ? t / tc - 1 : (t - tc) / (1 - tc);
  }
  if (Math.abs(n) < 0.02) n = 0; // deadzone
  return Math.max(-1, Math.min(1, n));
}

/** Throttle: full range minus→plus mapped to 0..1 (center is irrelevant). */
function normalizeThrottle(cal: ChannelCal, v: number): number {
  const span = cal.plus - cal.minus;
  if (Math.abs(span) < 1e-6) return 0;
  return Math.max(0, Math.min(1, (v - cal.minus) / span));
}

function loadProfiles(): Record<string, DeviceProfile> {
  try {
    return JSON.parse(localStorage.getItem(PROFILES_KEY) ?? '{}');
  } catch {
    return {};
  }
}

export class InputManager {
  private writer: SeqlockWriter;
  private channels = new Float32Array(RC_CHANNELS);
  private profiles: Record<string, DeviceProfile> = loadProfiles();
  /** device id to use, or 'auto' */
  selectedDeviceId: string = localStorage.getItem(SELECTED_KEY) ?? 'auto';

  /** true once any gamepad input was seen; keyboard is fallback until then */
  gamepadActive = false;
  /** all connected pads, refreshed every update() — for UI/wizard */
  rawPads: RawPad[] = [];
  /** the pad currently driving the sim (null = keyboard) */
  activePad: RawPad | null = null;
  activeProfile: DeviceProfile | null = null;
  /** wizard sets this to suspend Enter/R handling and arm processing */
  wizardActive = false;

  armed = false;
  turtle = false;
  onReset: (() => void) | null = null;
  onExperimentToggle: (() => void) | null = null;
  onExperimentAircraftToggle: (() => void) | null = null;
  onArmToggle: ((armed: boolean) => void) | null = null;
  onStatus: ((text: string) => void) | null = null;

  // keyboard state
  private keys = new Set<string>();
  private kbThrottle = 0; // 0..1, sticky
  private prevArmPressed = false;
  private armInhibitUntilOff = false;
  private prevResetActive = false;
  private prevExperimentActive = false;
  private experimentSwitchInitialized = false;
  private announcedIds = new Set<string>();

  constructor(writer: SeqlockWriter) {
    this.writer = writer;
    this.channels.fill(1000);
    this.channels[0] = this.channels[1] = this.channels[3] = 1500;

    window.addEventListener('keydown', (e: KeyboardEvent) => {
      const target = e.target;
      const typing = target instanceof HTMLElement
        && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(target.tagName));
      if (e.repeat || this.wizardActive || typing) return;
      this.keys.add(e.code);
      if (e.code === 'KeyR') this.onReset?.();
      if (e.code === 'Space') { e.preventDefault(); this.onExperimentToggle?.(); }
      if (e.code === 'KeyM') this.onExperimentAircraftToggle?.();
      if (e.code === 'Enter') this.toggleArm();
      if (e.code === 'KeyT') {
        this.turtle = !this.turtle;
        this.onStatus?.(`turtle mode ${this.turtle ? 'ON — arm, then use roll/pitch stick' : 'OFF'}`);
      }
    });
    window.addEventListener('keyup', (e: KeyboardEvent) => this.keys.delete(e.code));
    window.addEventListener('gamepadconnected', (e: GamepadEvent) => {
      this.onStatus?.(`gamepad connected: ${e.gamepad.id} (${e.gamepad.axes.length} axes)`);
    });
  }

  // ---- profile management ----

  /**
   * Adopt the dev server's machine-wide calibration store (per-origin
   * localStorage would otherwise force a recalibration on every dev-server
   * port). Newer per-device calibration wins on either side; the merged
   * result is written back wherever it differs. No endpoint (static build)
   * means no change at all.
   */
  async syncWithDevServer(): Promise<void> {
    const remote = await pullGamepadProfiles();
    if (!remote) return;
    this.syncAvailable = true;
    const { merged, changedLocal, changedRemote } = mergeProfileStores(
      { profiles: this.profiles, selected: this.selectedDeviceId },
      remote,
      localStorage.getItem(SELECTED_KEY) !== null,
    );
    if (changedLocal) {
      this.profiles = merged.profiles;
      this.selectedDeviceId = merged.selected;
      localStorage.setItem(PROFILES_KEY, JSON.stringify(this.profiles));
      localStorage.setItem(SELECTED_KEY, this.selectedDeviceId);
      const calibrated = Object.values(this.profiles).filter((profile) => profile.calibratedAt).length;
      if (calibrated) this.onStatus?.(`controller calibration synced from this machine (${calibrated} device${calibrated === 1 ? '' : 's'})`);
    }
    if (changedRemote) this.pushToDevServer();
  }

  private syncAvailable = false;
  private pushDebounce: ReturnType<typeof setTimeout> | null = null;

  private pushToDevServer(): void {
    if (!this.syncAvailable) return;
    if (this.pushDebounce) clearTimeout(this.pushDebounce);
    this.pushDebounce = setTimeout(() => {
      pushGamepadProfiles({ profiles: this.profiles, selected: this.selectedDeviceId });
    }, 300);
  }

  profileFor(id: string): DeviceProfile {
    return this.profiles[id] ?? presetProfileFor(id);
  }

  isCalibrated(id: string): boolean {
    return !!this.profiles[id]?.calibratedAt;
  }

  saveProfile(profile: DeviceProfile): void {
    this.profiles[profile.id] = profile;
    localStorage.setItem(PROFILES_KEY, JSON.stringify(this.profiles));
    this.onStatus?.(`calibration saved for ${profile.id.slice(0, 40)}`);
    this.pushToDevServer();
  }

  clearProfile(id: string): void {
    delete this.profiles[id];
    localStorage.setItem(PROFILES_KEY, JSON.stringify(this.profiles));
    this.pushToDevServer();
  }

  applyPreset(id: string, preset: 'radio' | 'xbox'): void {
    this.saveProfile(preset === 'radio' ? radioPresetProfile(id) : xboxPresetProfile(id));
  }

  selectDevice(idOrAuto: string): void {
    this.selectedDeviceId = idOrAuto;
    localStorage.setItem(SELECTED_KEY, idOrAuto);
    this.pushToDevServer();
  }

  // ---- arming ----

  toggleArm(): void {
    this.armed = !this.armed;
    this.onArmToggle?.(this.armed);
  }

  /** Debug-panel flight playback control; normal pilot input remains unchanged. */
  setKeyboardThrottle(value: number): void {
    this.kbThrottle = Math.max(0, Math.min(1, value));
  }

  private setArm(on: boolean): void {
    if (this.armed !== on) {
      this.armed = on;
      this.onArmToggle?.(on);
    }
  }

  /** Aircraft/FC changes must not immediately re-arm from a held switch. */
  forceDisarmUntilSwitchOff(): void {
    this.armInhibitUntilOff = true;
    this.setArm(false);
  }

  private followArmSwitch(on: boolean): void {
    if (this.armInhibitUntilOff) {
      if (!on) this.armInhibitUntilOff = false;
      this.setArm(false);
      return;
    }
    this.setArm(on);
  }

  // ---- per-frame update ----

  /** Poll inputs and publish RC channels. Call once per rAF. */
  update(dtS: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    this.rawPads = [];
    for (const p of pads) {
      if (!p || !p.connected) continue;
      this.rawPads.push({
        index: p.index,
        id: p.id,
        axes: p.axes.slice(0, 12) as number[],
        buttons: p.buttons.slice(0, 16).map((b) => b.pressed),
      });
      if (!this.announcedIds.has(p.id)) {
        this.announcedIds.add(p.id);
        this.onStatus?.(
          `gamepad: ${p.id.slice(0, 48)} — ${this.isCalibrated(p.id) ? 'calibrated ✓' : 'not calibrated (panel: \`)'}`,
        );
      }
    }

    // device selection: explicit id > radio by name > active device > first
    let pad: RawPad | null = null;
    if (this.selectedDeviceId !== 'auto') {
      pad = this.rawPads.find((p) => p.id === this.selectedDeviceId) ?? null;
    }
    if (!pad && this.selectedDeviceId !== 'keyboard') {
      pad =
        this.rawPads.find((p) => RADIO_ID_RE.test(p.id)) ??
        this.rawPads.find(
          (p) => p.axes.some((a) => Math.abs(a) > 0.08) || p.buttons.some((b) => b),
        ) ??
        this.rawPads[0] ??
        null;
    }
    this.activePad = pad;
    this.activeProfile = pad ? this.profileFor(pad.id) : null;

    if (
      pad &&
      !this.gamepadActive &&
      (pad.axes.some((a) => Math.abs(a) > 0.08) || pad.buttons.some((b) => b))
    ) {
      this.gamepadActive = true;
    }

    let roll = 0;
    let pitch = 0;
    let yaw = 0;
    let thr = this.kbThrottle;

    if (pad && this.gamepadActive && this.activeProfile && !this.wizardActive) {
      const prof = this.activeProfile;
      roll = normalize(prof.roll, pad.axes[prof.roll.axis] ?? 0);
      pitch = normalize(prof.pitch, pad.axes[prof.pitch.axis] ?? 0);
      yaw = normalize(prof.yaw, pad.axes[prof.yaw.axis] ?? 0);
      thr = normalizeThrottle(prof.throttle, pad.axes[prof.throttle.axis] ?? 0);

      if (prof.arm?.type === 'button') {
        const pressed = pad.buttons[prof.arm.button] ?? false;
        if (prof.arm.behavior === 'toggle') {
          if (this.armInhibitUntilOff) {
            if (!pressed) this.armInhibitUntilOff = false;
            this.setArm(false);
          } else if (pressed && !this.prevArmPressed) {
            this.toggleArm();
          }
        } else {
          // A calibrated radio switch must follow its physical state. Treating
          // it as a momentary toggle can leave AUX1 opposite to the switch.
          this.followArmSwitch(pressed);
        }
        this.prevArmPressed = pressed;
      } else if (prof.arm?.type === 'axis') {
        const v = pad.axes[prof.arm.axis] ?? prof.arm.offRaw;
        // follow the switch: armed when raw is closer to the ON endpoint
        this.followArmSwitch(Math.abs(v - prof.arm.onRaw) < Math.abs(v - prof.arm.offRaw));
      }

      // reset switch/button: fire on the OFF -> ON edge
      const rst = prof.reset;
      let resetActive = false;
      if (rst?.type === 'button') {
        resetActive = pad.buttons[rst.button] ?? false;
      } else if (rst?.type === 'axis') {
        const v = pad.axes[rst.axis] ?? rst.offRaw;
        resetActive = Math.abs(v - rst.onRaw) < Math.abs(v - rst.offRaw);
      }
      if (resetActive && !this.prevResetActive) this.onReset?.();
      this.prevResetActive = resetActive;

      const experiment = prof.experiment;
      let experimentActive = false;
      if (experiment?.type === 'button') {
        experimentActive = pad.buttons[experiment.button] ?? false;
        if (experimentActive && !this.prevExperimentActive) this.onExperimentToggle?.();
      } else if (experiment?.type === 'axis') {
        const v = pad.axes[experiment.axis] ?? experiment.offRaw;
        experimentActive = Math.abs(v - experiment.onRaw) < Math.abs(v - experiment.offRaw);
        if (this.experimentSwitchInitialized && experimentActive !== this.prevExperimentActive) {
          this.onExperimentToggle?.();
        }
      }
      this.prevExperimentActive = experimentActive;
      this.experimentSwitchInitialized = Boolean(experiment);
    } else if (!this.wizardActive) {
      // keyboard: arrows = roll/pitch, A/D = yaw, W/S = throttle
      const rate = 1.0;
      if (this.keys.has('ArrowLeft')) roll = -rate;
      if (this.keys.has('ArrowRight')) roll = rate;
      if (this.keys.has('ArrowUp')) pitch = rate; // stick forward = nose down
      if (this.keys.has('ArrowDown')) pitch = -rate;
      if (this.keys.has('KeyA')) yaw = -rate;
      if (this.keys.has('KeyD')) yaw = rate;
      const thrRate = 0.8;
      if (this.keys.has('KeyW')) this.kbThrottle += thrRate * dtS;
      if (this.keys.has('KeyS')) this.kbThrottle -= thrRate * dtS;
      this.kbThrottle = Math.max(0, Math.min(1, this.kbThrottle));
      thr = this.kbThrottle;
    }

    if (!this.wizardActive) {
      this.channels[0] = 1500 + roll * 500;
      this.channels[1] = 1500 + pitch * 500;
      this.channels[2] = 1000 + thr * 1000;
      this.channels[3] = 1500 + yaw * 500;
      this.channels[4] = this.armed ? 1800 : 1000;
      this.channels[5] = this.turtle ? 1800 : 1000;
    } else {
      // hold neutral, disarmed while calibrating
      this.channels[0] = this.channels[1] = this.channels[3] = 1500;
      this.channels[2] = 1000;
      this.channels[4] = 1000;
      this.channels[5] = 1000;
    }

    this.writer.write(() => {
      this.writer.payloadF32.set(this.channels.subarray(0, RC_CHANNELS));
    });
  }

  get throttlePct(): number {
    return (this.channels[2] - 1000) / 10;
  }

  /** Normalized RP-T-Y values stored alongside lap replays. */
  get replayControls(): readonly [number, number, number, number] {
    return [
      (this.channels[0] - 1500) / 500,
      (this.channels[1] - 1500) / 500,
      (this.channels[2] - 1000) / 1000,
      (this.channels[3] - 1500) / 500,
    ];
  }

  get aux1(): number {
    return this.channels[4];
  }

  get armMappingStatus(): string {
    const arm = this.activeProfile?.arm;
    const pad = this.activePad;
    if (!arm || !pad) return 'ARM mapping: none';
    if (arm.type === 'button') {
      return `ARM button ${arm.button} ${pad.buttons[arm.button] ? 'pressed' : 'released'} (${arm.behavior ?? 'hold'})`;
    }
    const raw = pad.axes[arm.axis] ?? 0;
    const on = Math.abs(raw - arm.onRaw) < Math.abs(raw - arm.offRaw);
    return `ARM axis ${arm.axis}: raw ${raw.toFixed(2)}, ON ${arm.onRaw.toFixed(2)}, OFF ${arm.offRaw.toFixed(2)} → ${on ? 'ON' : 'OFF'}`;
  }
}
