/**
 * Guided stick/switch calibration wizard.
 *
 * For each flight channel it prompts a deflection, auto-detects WHICH axis
 * moved (largest deviation from the centered snapshot), and records the raw
 * value — capturing axis assignment, inversion, and gimbal asymmetry in one
 * pass. The arm step also watches buttons, so pads and radio switches both
 * work. The resulting DeviceProfile is persisted per device id.
 */
import { InputManager, DeviceProfile, ArmCal, RawPad } from './input';

interface StepDef {
  key: string;
  title: string;
  detail: string;
  kind: 'center' | 'plus' | 'minus' | 'arm-on' | 'arm-off';
  channel?: 'roll' | 'pitch' | 'throttle' | 'yaw';
}

const STEPS: StepDef[] = [
  {
    key: 'center',
    title: 'Center everything',
    detail: 'Both sticks centered, throttle all the way DOWN. Then Capture.',
    kind: 'center',
  },
  { key: 'roll+', title: 'Roll — full RIGHT', detail: 'Hold the roll stick fully right.', kind: 'plus', channel: 'roll' },
  { key: 'roll-', title: 'Roll — full LEFT', detail: 'Hold the roll stick fully left.', kind: 'minus', channel: 'roll' },
  { key: 'pitch+', title: 'Pitch — full FORWARD', detail: 'Push the pitch stick fully away from you.', kind: 'plus', channel: 'pitch' },
  { key: 'pitch-', title: 'Pitch — full BACK', detail: 'Pull the pitch stick fully toward you.', kind: 'minus', channel: 'pitch' },
  { key: 'thr+', title: 'Throttle — FULL', detail: 'Throttle stick all the way up.', kind: 'plus', channel: 'throttle' },
  { key: 'thr-', title: 'Throttle — LOW', detail: 'Throttle stick all the way down.', kind: 'minus', channel: 'throttle' },
  { key: 'yaw+', title: 'Yaw — full RIGHT', detail: 'Hold the yaw stick fully right.', kind: 'plus', channel: 'yaw' },
  { key: 'yaw-', title: 'Yaw — full LEFT', detail: 'Hold the yaw stick fully left.', kind: 'minus', channel: 'yaw' },
  {
    key: 'arm-on',
    title: 'ARM — switch ON',
    detail: 'Flip the switch (or hold the button) you want as your arm switch.',
    kind: 'arm-on',
  },
  {
    key: 'arm-off',
    title: 'ARM — switch OFF',
    detail: 'Return the arm switch to its OFF position (or release the button).',
    kind: 'arm-off',
  },
];

const DETECT_THRESHOLD = 0.35;

export function startCalibration(
  input: InputManager,
  deviceId: string,
  onDone: (saved: boolean) => void,
): void {
  const overlay = document.createElement('div');
  overlay.id = 'wizard';
  overlay.innerHTML = `
    <div id="wizard-box">
      <div id="wizard-step"></div>
      <h2 id="wizard-title"></h2>
      <div id="wizard-detail"></div>
      <div id="wizard-detect">&nbsp;</div>
      <div id="wizard-buttons">
        <button id="wizard-capture">Capture</button>
        <button id="wizard-cancel">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const el = {
    step: overlay.querySelector('#wizard-step')!,
    title: overlay.querySelector('#wizard-title')!,
    detail: overlay.querySelector('#wizard-detail')!,
    detect: overlay.querySelector('#wizard-detect')!,
    capture: overlay.querySelector('#wizard-capture') as HTMLButtonElement,
    cancel: overlay.querySelector('#wizard-cancel') as HTMLButtonElement,
  };

  input.wizardActive = true;
  let stepIdx = 0;
  let center: number[] = [];
  const plusCap: Record<string, { axis: number; raw: number }> = {};
  const minusCap: Record<string, { axis: number; raw: number }> = {};
  let armOn: { kind: 'axis'; axis: number; raw: number } | { kind: 'button'; button: number } | null = null;
  let armOffRaw = 0;
  let rafId = 0;

  const pad = (): RawPad | null => input.rawPads.find((p) => p.id === deviceId) ?? null;

  /** Most-deviated axis vs the centered snapshot (and pressed button if asked). */
  function detect(withButtons: boolean): { axis: number; raw: number; dev: number } | { button: number } | null {
    const p = pad();
    if (!p) return null;
    if (withButtons) {
      const btn = p.buttons.findIndex((b) => b);
      if (btn >= 0) return { button: btn };
    }
    let best = -1;
    let bestDev = 0;
    for (let i = 0; i < p.axes.length; i++) {
      const dev = Math.abs(p.axes[i] - (center[i] ?? 0));
      if (dev > bestDev) {
        bestDev = dev;
        best = i;
      }
    }
    if (best >= 0 && bestDev >= DETECT_THRESHOLD) {
      return { axis: best, raw: p.axes[best], dev: bestDev };
    }
    return null;
  }

  function showStep(): void {
    const s = STEPS[stepIdx];
    el.step.textContent = `step ${stepIdx + 1} / ${STEPS.length}`;
    el.title.textContent = s.title;
    el.detail.textContent = s.detail;
  }

  function liveLoop(): void {
    const s = STEPS[stepIdx];
    const p = pad();
    if (!p) {
      el.detect.textContent = 'device disconnected!';
    } else if (s.kind === 'center') {
      el.detect.textContent = `axes: ${p.axes.map((a) => a.toFixed(2)).join('  ')}`;
    } else if (s.kind === 'minus') {
      const chan = s.channel!;
      const ax = plusCap[chan]?.axis;
      el.detect.textContent =
        ax !== undefined ? `axis ${ax} (from previous step): ${(p.axes[ax] ?? 0).toFixed(2)}` : '—';
    } else if (s.kind === 'arm-off') {
      if (armOn && 'axis' in armOn) {
        el.detect.textContent = `axis ${armOn.axis}: ${(p.axes[armOn.axis] ?? 0).toFixed(2)}`;
      } else if (armOn && 'button' in armOn) {
        el.detect.textContent = `button ${armOn.button}: ${p.buttons[armOn.button] ? 'pressed' : 'released'}`;
      }
    } else {
      const d = detect(s.kind === 'arm-on');
      if (d && 'button' in d) {
        el.detect.textContent = `detected: button ${d.button}`;
      } else if (d && 'axis' in d) {
        el.detect.textContent = `detected: axis ${d.axis} → ${d.raw.toFixed(2)}`;
      } else {
        el.detect.textContent = 'waiting for movement…';
      }
    }
    rafId = requestAnimationFrame(liveLoop);
  }

  function finish(saved: boolean): void {
    cancelAnimationFrame(rafId);
    input.wizardActive = false;
    overlay.remove();
    onDone(saved);
  }

  function capture(): void {
    const s = STEPS[stepIdx];
    const p = pad();
    if (!p) return;

    if (s.kind === 'center') {
      center = [...p.axes];
    } else if (s.kind === 'plus') {
      const d = detect(false);
      if (!d || !('axis' in d)) {
        el.detect.textContent = 'no clear movement detected — hold the deflection and try again';
        return;
      }
      plusCap[s.channel!] = { axis: d.axis, raw: d.raw };
    } else if (s.kind === 'minus') {
      const chan = s.channel!;
      const ax = plusCap[chan]?.axis;
      if (ax === undefined) return;
      minusCap[chan] = { axis: ax, raw: p.axes[ax] ?? 0 };
    } else if (s.kind === 'arm-on') {
      const d = detect(true);
      if (!d) {
        el.detect.textContent = 'flip the switch / press the button, then Capture';
        return;
      }
      armOn = 'button' in d ? { kind: 'button', button: d.button } : { kind: 'axis', axis: d.axis, raw: d.raw };
    } else if (s.kind === 'arm-off') {
      if (armOn && 'axis' in armOn) {
        armOffRaw = p.axes[armOn.axis] ?? 0;
      }
    }

    stepIdx++;
    if (stepIdx >= STEPS.length) {
      save();
    } else {
      showStep();
    }
  }

  function save(): void {
    const mkChan = (chan: 'roll' | 'pitch' | 'throttle' | 'yaw') => {
      const plus = plusCap[chan];
      const minus = minusCap[chan];
      return {
        axis: plus.axis,
        plus: plus.raw,
        minus: minus.raw,
        center: center[plus.axis] ?? (plus.raw + minus.raw) / 2,
      };
    };
    let arm: ArmCal = null;
    if (armOn && 'button' in armOn) {
      arm = { type: 'button', button: armOn.button };
    } else if (armOn && 'axis' in armOn) {
      arm = { type: 'axis', axis: armOn.axis, onRaw: armOn.raw, offRaw: armOffRaw };
    }
    const profile: DeviceProfile = {
      id: deviceId,
      roll: mkChan('roll'),
      pitch: mkChan('pitch'),
      throttle: mkChan('throttle'),
      yaw: mkChan('yaw'),
      arm,
      calibratedAt: new Date().toISOString(),
    };
    input.saveProfile(profile);
    finish(true);
  }

  el.capture.addEventListener('click', capture);
  el.cancel.addEventListener('click', () => finish(false));
  showStep();
  liveLoop();
}
