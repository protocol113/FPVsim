/**
 * Hands-free stick/switch calibration wizard.
 *
 * Every step auto-captures: the wizard watches the device, and when it sees a
 * clear deflection held steady (~0.6 s) on an axis it hasn't assigned yet, it
 * records it and advances — no clicking between steps. Direction steps of the
 * same stick require the opposite side of the axis captured moments before.
 * The center step captures once everything has been still for a moment.
 *
 * Arm, reset, and Physics Lab A/B get assigned to a switch (axis) or button the same way, and
 * are skippable. The resulting DeviceProfile (axis, raw plus/center/minus per
 * channel → inversion and gimbal asymmetry included) persists per device id.
 */
import { InputManager, DeviceProfile, ArmCal, RawPad } from './input';

type Channel = 'roll' | 'pitch' | 'throttle' | 'yaw';

interface StepDef {
  key: string;
  title: string;
  detail: string;
  kind: 'center' | 'plus' | 'minus' | 'sw-on' | 'sw-off';
  channel?: Channel;
  /** for sw-on/sw-off: which switch slot */
  slot?: 'arm' | 'reset' | 'experiment';
  skippable?: boolean;
}

const STEPS: StepDef[] = [
  {
    key: 'center',
    title: 'Center everything',
    detail: 'Both sticks centered, throttle all the way DOWN, switches to their resting position. Hold still…',
    kind: 'center',
  },
  { key: 'thr+', title: 'Throttle — FULL', detail: 'Push the throttle all the way UP and hold.', kind: 'plus', channel: 'throttle' },
  { key: 'thr-', title: 'Throttle — LOW', detail: 'Throttle all the way DOWN and hold.', kind: 'minus', channel: 'throttle' },
  { key: 'yaw+', title: 'Yaw — RIGHT', detail: 'Hold the yaw stick fully RIGHT.', kind: 'plus', channel: 'yaw' },
  { key: 'yaw-', title: 'Yaw — LEFT', detail: 'Hold the yaw stick fully LEFT.', kind: 'minus', channel: 'yaw' },
  { key: 'pitch+', title: 'Pitch — FORWARD', detail: 'Push the pitch stick fully FORWARD (away from you) and hold.', kind: 'plus', channel: 'pitch' },
  { key: 'pitch-', title: 'Pitch — BACK', detail: 'Pull the pitch stick fully BACK (toward you) and hold.', kind: 'minus', channel: 'pitch' },
  { key: 'roll+', title: 'Roll — RIGHT', detail: 'Hold the roll stick fully RIGHT.', kind: 'plus', channel: 'roll' },
  { key: 'roll-', title: 'Roll — LEFT', detail: 'Hold the roll stick fully LEFT.', kind: 'minus', channel: 'roll' },
  {
    key: 'arm-on',
    title: 'ARM switch — ON',
    detail: 'Flip the switch you want to arm with into its ARM position (or hold a button).',
    kind: 'sw-on',
    slot: 'arm',
    skippable: true,
  },
  {
    key: 'arm-off',
    title: 'ARM switch — OFF',
    detail: 'Return the arm switch to its DISARMED position (or release the button).',
    kind: 'sw-off',
    slot: 'arm',
  },
  {
    key: 'reset-on',
    title: 'RESET switch — ON',
    detail: 'Flip/hold the switch or button you want for crash reset.',
    kind: 'sw-on',
    slot: 'reset',
    skippable: true,
  },
  {
    key: 'reset-off',
    title: 'RESET switch — OFF',
    detail: 'Return the reset switch to its resting position (or release).',
    kind: 'sw-off',
    slot: 'reset',
  },
  {
    key: 'experiment-on',
    title: 'PHYSICS A/B switch — OTHER POSITION',
    detail: 'Flip the switch you want to use for swapping blinded Physics Lab candidates.',
    kind: 'sw-on',
    slot: 'experiment',
    skippable: true,
  },
  {
    key: 'experiment-off',
    title: 'PHYSICS A/B switch — RESTING POSITION',
    detail: 'Return the Physics Lab candidate switch to its resting position.',
    kind: 'sw-off',
    slot: 'experiment',
  },
];

// detection tuning
const DEFLECT_THRESHOLD = 0.45; // deviation from center that counts as intent
const STABLE_EPS = 0.12; // value drift allowed while "holding"
const HOLD_MS = 600; // hold time to auto-capture
const CENTER_STILL_MS = 900; // stillness required for the center snapshot
const CENTER_MIN_ELAPSED_MS = 1200; // give the user time to read the prompt
const FLASH_MS = 550; // "captured ✓" pause between steps

interface SwitchCapture {
  kind: 'axis' | 'button';
  axis?: number;
  raw?: number;
  button?: number;
}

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
      <div id="wizard-progress"></div>
      <div id="wizard-buttons">
        <button id="wizard-skip">Skip</button>
        <button id="wizard-cancel">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const el = {
    step: overlay.querySelector('#wizard-step')!,
    title: overlay.querySelector('#wizard-title')!,
    detail: overlay.querySelector('#wizard-detail')!,
    detect: overlay.querySelector('#wizard-detect') as HTMLElement,
    progress: overlay.querySelector('#wizard-progress')!,
    skip: overlay.querySelector('#wizard-skip') as HTMLButtonElement,
    cancel: overlay.querySelector('#wizard-cancel') as HTMLButtonElement,
  };

  input.wizardActive = true;
  let stepIdx = 0;
  let center: number[] = [];
  const plusCap: Partial<Record<Channel, { axis: number; raw: number }>> = {};
  const minusCap: Partial<Record<Channel, { axis: number; raw: number }>> = {};
  const swOn: Partial<Record<'arm' | 'reset' | 'experiment', SwitchCapture>> = {};
  const swOff: Partial<Record<'arm' | 'reset' | 'experiment', SwitchCapture>> = {};
  const assignedAxes = new Set<number>();
  const assignedButtons = new Set<number>();

  // per-step detection state
  let stepEnteredAt = performance.now();
  let candidate: { type: 'axis' | 'button'; index: number; value: number; since: number } | null =
    null;
  let stillSince = performance.now();
  let lastAxes: number[] = [];
  let flashUntil = 0;
  let rafId = 0;

  const pad = (): RawPad | null => input.rawPads.find((p) => p.id === deviceId) ?? null;

  function enterStep(): void {
    const s = STEPS[stepIdx];
    el.step.textContent = `step ${stepIdx + 1} / ${STEPS.length}`;
    el.title.textContent = s.title;
    el.detail.textContent = s.detail;
    el.skip.style.display = s.skippable ? '' : 'none';
    el.progress.textContent = STEPS.map((_st, i) =>
      i < stepIdx ? '●' : i === stepIdx ? '◉' : '○',
    ).join(' ');
    stepEnteredAt = performance.now();
    candidate = null;
    stillSince = performance.now();
  }

  function flashAndAdvance(text: string, skipToIdx?: number): void {
    el.detect.textContent = text;
    el.detect.classList.add('wizard-captured');
    flashUntil = performance.now() + FLASH_MS;
    stepIdx = skipToIdx ?? stepIdx + 1;
    if (stepIdx >= STEPS.length) {
      save();
      return;
    }
    setTimeout(() => {
      el.detect.classList.remove('wizard-captured');
      enterStep();
    }, FLASH_MS);
  }

  /** Track a candidate control and return true once it has been held steady. */
  function heldSteady(type: 'axis' | 'button', index: number, value: number): boolean {
    const now = performance.now();
    if (
      candidate &&
      candidate.type === type &&
      candidate.index === index &&
      Math.abs(candidate.value - value) <= STABLE_EPS
    ) {
      candidate.value = value;
      return now - candidate.since >= HOLD_MS;
    }
    candidate = { type, index, value, since: now };
    return false;
  }

  function tick(): void {
    rafId = requestAnimationFrame(tick);
    if (performance.now() < flashUntil) return;
    const s = STEPS[stepIdx];
    const p = pad();
    if (!p) {
      el.detect.textContent = 'device disconnected!';
      return;
    }

    switch (s.kind) {
      case 'center': {
        const now = performance.now();
        const moved =
          lastAxes.length > 0 &&
          p.axes.some((a, i) => Math.abs(a - (lastAxes[i] ?? 0)) > 0.05);
        if (moved) stillSince = now;
        lastAxes = [...p.axes];
        const stillFor = now - stillSince;
        const ready = now - stepEnteredAt > CENTER_MIN_ELAPSED_MS && stillFor > CENTER_STILL_MS;
        el.detect.textContent = `axes: ${p.axes.map((a) => a.toFixed(2)).join('  ')}`;
        if (ready) {
          center = [...p.axes];
          flashAndAdvance('✓ center captured');
        }
        break;
      }

      case 'plus': {
        // strongest deviation on an axis not yet assigned to another channel
        let best = -1;
        let bestDev = 0;
        for (let i = 0; i < p.axes.length; i++) {
          if (assignedAxes.has(i)) continue;
          const dev = Math.abs(p.axes[i] - (center[i] ?? 0));
          if (dev > bestDev) {
            bestDev = dev;
            best = i;
          }
        }
        if (best >= 0 && bestDev >= DEFLECT_THRESHOLD) {
          el.detect.textContent = `axis ${best} → ${p.axes[best].toFixed(2)} — hold it…`;
          if (heldSteady('axis', best, p.axes[best])) {
            plusCap[s.channel!] = { axis: best, raw: p.axes[best] };
            assignedAxes.add(best);
            flashAndAdvance(`✓ axis ${best} captured`);
          }
        } else {
          el.detect.textContent = 'waiting for movement…';
          candidate = null;
        }
        break;
      }

      case 'minus': {
        const chan = s.channel!;
        const plus = plusCap[chan];
        if (!plus) {
          flashAndAdvance('…');
          break;
        }
        const v = p.axes[plus.axis] ?? 0;
        const c = center[plus.axis] ?? 0;
        // Must be well away from the captured plus end. For self-centering
        // sticks (center between the ends) also require real deviation from
        // center, so resting at center never captures. Throttle-like axes
        // rest AT an end (center ≈ minus), so the center-deviation test is
        // waived when the plus end is far from the centered snapshot.
        const awayFromPlus = Math.abs(v - plus.raw) >= DEFLECT_THRESHOLD;
        const centerIsAnEnd = Math.abs(plus.raw - c) >= 0.9;
        const deflectedFromCenter = Math.abs(v - c) >= 0.35;
        const ok = awayFromPlus && (centerIsAnEnd || deflectedFromCenter);
        el.detect.textContent = `axis ${plus.axis} → ${v.toFixed(2)} ${ok ? '— hold it…' : '(move to the opposite end)'}`;
        if (ok && heldSteady('axis', plus.axis, v)) {
          minusCap[chan] = { axis: plus.axis, raw: v };
          flashAndAdvance(`✓ axis ${plus.axis} captured`);
        }
        break;
      }

      case 'sw-on': {
        // a held button, or an unassigned axis pushed away from its rest value
        const btn = p.buttons.findIndex((b, i) => b && !assignedButtons.has(i));
        if (btn >= 0) {
          el.detect.textContent = `button ${btn} — hold it…`;
          if (heldSteady('button', btn, 1)) {
            swOn[s.slot!] = { kind: 'button', button: btn };
            assignedButtons.add(btn);
            flashAndAdvance(`✓ button ${btn} captured`);
          }
          break;
        }
        let best = -1;
        let bestDev = 0;
        for (let i = 0; i < p.axes.length; i++) {
          if (assignedAxes.has(i)) continue;
          const dev = Math.abs(p.axes[i] - (center[i] ?? 0));
          if (dev > bestDev) {
            bestDev = dev;
            best = i;
          }
        }
        if (best >= 0 && bestDev >= DEFLECT_THRESHOLD) {
          el.detect.textContent = `axis ${best} → ${p.axes[best].toFixed(2)} — hold it…`;
          if (heldSteady('axis', best, p.axes[best])) {
            swOn[s.slot!] = { kind: 'axis', axis: best, raw: p.axes[best] };
            assignedAxes.add(best);
            flashAndAdvance(`✓ axis ${best} captured`);
          }
        } else {
          el.detect.textContent = 'flip the switch / hold the button…';
          candidate = null;
        }
        break;
      }

      case 'sw-off': {
        const on = swOn[s.slot!];
        if (!on) {
          flashAndAdvance('…');
          break;
        }
        if (on.kind === 'button') {
          const released = !(p.buttons[on.button!] ?? false);
          el.detect.textContent = `button ${on.button}: ${released ? 'released' : 'still held'}`;
          if (released && heldSteady('button', on.button!, 0)) {
            swOff[s.slot!] = { kind: 'button', button: on.button };
            flashAndAdvance('✓ captured');
          }
        } else {
          const v = p.axes[on.axis!] ?? 0;
          const movedAway = Math.abs(v - (on.raw ?? 0)) > 0.4;
          el.detect.textContent = `axis ${on.axis} → ${v.toFixed(2)} ${movedAway ? '— hold it…' : '(return the switch)'}`;
          if (movedAway && heldSteady('axis', on.axis!, v)) {
            swOff[s.slot!] = { kind: 'axis', axis: on.axis, raw: v };
            flashAndAdvance('✓ captured');
          }
        }
        break;
      }
    }
  }

  function finish(saved: boolean): void {
    cancelAnimationFrame(rafId);
    input.wizardActive = false;
    overlay.remove();
    onDone(saved);
  }

  function mkSwitch(slot: 'arm' | 'reset' | 'experiment'): ArmCal {
    const on = swOn[slot];
    if (!on) return null;
    if (on.kind === 'button') return { type: 'button', button: on.button!, behavior: 'hold' };
    const off = swOff[slot];
    return {
      type: 'axis',
      axis: on.axis!,
      onRaw: on.raw!,
      offRaw: off?.kind === 'axis' ? off.raw! : (center[on.axis!] ?? 0),
    };
  }

  function save(): void {
    const mkChan = (chan: Channel) => {
      const plus = plusCap[chan]!;
      const minus = minusCap[chan]!;
      return {
        axis: plus.axis,
        plus: plus.raw,
        minus: minus.raw,
        center: center[plus.axis] ?? (plus.raw + minus.raw) / 2,
      };
    };
    const profile: DeviceProfile = {
      id: deviceId,
      roll: mkChan('roll'),
      pitch: mkChan('pitch'),
      throttle: mkChan('throttle'),
      yaw: mkChan('yaw'),
      arm: mkSwitch('arm'),
      reset: mkSwitch('reset'),
      experiment: mkSwitch('experiment'),
      calibratedAt: new Date().toISOString(),
    };
    input.saveProfile(profile);
    finish(true);
  }

  el.skip.addEventListener('click', () => {
    const s = STEPS[stepIdx];
    // skipping a sw-on also skips its sw-off partner
    const next = s.kind === 'sw-on' ? stepIdx + 2 : stepIdx + 1;
    if (next >= STEPS.length) {
      save();
    } else {
      stepIdx = next;
      enterStep();
    }
  });
  el.cancel.addEventListener('click', () => finish(false));
  enterStep();
  tick();
}
