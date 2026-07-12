/**
 * Main thread: orchestration, input polling, rendering, HUD, debug panel,
 * tuning-bridge client. Physics/FC live in the sim worker.
 */
import { createSAB, CTRL_I32, REGION, POSE_F64, TELEM_F32 } from './sab/layout';
import { SeqlockWriter, SeqlockReader } from './sab/seqlock';
import { InputManager } from './input/input';
import { SimRenderer, defaultRenderSettings } from './render/scene';

function fatal(message: string): never {
  const el = document.getElementById('fatal')!;
  el.style.display = 'grid';
  el.textContent = `FATAL\n\n${message}`;
  throw new Error(message);
}

if (!crossOriginIsolated) {
  fatal(
    'crossOriginIsolated === false.\n' +
      'SharedArrayBuffer is unavailable, so the sim workers cannot run.\n' +
      'Serve with COOP: same-origin and COEP: require-corp.',
  );
}

// ---------------- SAB + worker ----------------

const sab = createSAB();
const ctrl = new Int32Array(sab, REGION.CONTROL.byteOffset, 16);
const rcWriter = new SeqlockWriter(sab, REGION.RC_INPUT.byteOffset, REGION.RC_INPUT.byteLength);
const poseReader = new SeqlockReader(sab, REGION.POSE.byteOffset, REGION.POSE.byteLength);
const telemReader = new SeqlockReader(sab, REGION.TELEMETRY.byteOffset, REGION.TELEMETRY.byteLength);

const worker = new Worker(new URL('./workers/sim.worker.ts', import.meta.url), { type: 'module' });

// ---------------- UI elements ----------------

const hudTL = document.getElementById('hud-tl')!;
const hudTR = document.getElementById('hud-tr')!;
const armedBanner = document.getElementById('armed-banner')!;
const throttleFill = document.getElementById('throttle-fill')!;
const toastEl = document.getElementById('toast')!;
const panel = document.getElementById('panel')!;

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function toast(text: string, ms = 2600): void {
  toastEl.textContent = text;
  toastEl.style.opacity = '1';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.style.opacity = '0'), ms);
}

// ---------------- input ----------------

const input = new InputManager(rcWriter);
input.onReset = () => {
  input.armed = false;
  Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  toast('reset');
};
input.onStatus = (text) => toast(text, 3500);
input.onArmToggle = (armed) => {
  if (armed && Atomics.load(ctrl, CTRL_I32.CRASHED) === 1) {
    Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  }
};

// ---------------- renderer ----------------

const settings = { ...defaultRenderSettings };
const renderer = new SimRenderer(document.getElementById('app')!, settings);

// ---------------- debug panel ----------------

let panelOpen = false;
window.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.code === 'Backquote') {
    panelOpen = !panelOpen;
    panel.style.display = panelOpen ? 'block' : 'none';
  }
});

function buildPanel(): void {
  panel.innerHTML = `
    <h3>view</h3>
    <label>FOV <input id="p-fov" type="range" min="60" max="140" value="${settings.fovDeg}"><span id="p-fov-v">${settings.fovDeg}</span></label>
    <label>camera tilt <input id="p-tilt" type="range" min="0" max="60" value="${settings.cameraTiltDeg}"><span id="p-tilt-v">${settings.cameraTiltDeg}°</span></label>
    <label>resolution <input id="p-res" type="range" min="30" max="100" value="${Math.round(settings.resolutionScale * 100)}"><span id="p-res-v">${Math.round(settings.resolutionScale * 100)}%</span></label>
    <h3>gamepad <button id="p-preset-radio">radio (AETR)</button> <button id="p-preset-xbox">xbox</button></h3>
    <div id="p-gp-live">none detected — focus this tab and move a stick / press a button</div>
    <div id="p-map"></div>
    <h3>Betaflight CLI (paste diff, then Apply)</h3>
    <textarea id="p-cli" placeholder="set p_pitch = 55&#10;set roll_srate = 70&#10;save"></textarea>
    <button id="p-cli-send">Apply to FC</button>
    <div id="cli-out"></div>
    <h3>blackbox</h3>
    <button id="p-bbl">Download latest .BFL</button>
    <h3>tuning bridge</h3>
    <div>edit <b>tuning/params.json</b> — applies live.<br>telemetry sessions →
    <b>tuning/telemetry/</b> on disarm.</div>
  `;
  const bind = (id: string, cb: (v: number) => void, label: string, fmt: (v: number) => string) => {
    const el = document.getElementById(id) as HTMLInputElement;
    el.addEventListener('input', () => {
      const v = Number(el.value);
      cb(v);
      document.getElementById(`${id}-v`)!.textContent = fmt(v);
      renderer.applySettings();
    });
    void label;
  };
  bind('p-fov', (v) => (settings.fovDeg = v), 'fov', (v) => `${v}`);
  bind('p-tilt', (v) => (settings.cameraTiltDeg = v), 'tilt', (v) => `${v}°`);
  bind('p-res', (v) => (settings.resolutionScale = v / 100), 'res', (v) => `${v}%`);

  // gamepad mapping (rebuilt on preset change)
  const AXES = [0, 1, 2, 3, 4, 5, 6, 7];
  const buildMapping = (): void => {
    const mapDiv = document.getElementById('p-map')!;
    const chans = ['roll', 'pitch', 'throttle', 'yaw'] as const;
    mapDiv.innerHTML =
      chans
        .map((c) => {
          const m = input.mapping[c];
          return `<label>${c}
        axis <select data-ch="${c}" class="p-axis">${AXES.map(
          (a) => `<option value="${a}" ${a === m.axis ? 'selected' : ''}>${a}</option>`,
        ).join('')}</select>
        inv <input type="checkbox" class="p-inv" data-ch="${c}" ${m.invert ? 'checked' : ''}>
      </label>`;
        })
        .join('') +
      `<label>arm switch axis (radio CH5+; -1 = off)
        <select id="p-armaxis">${[-1, ...AXES].map(
          (a) => `<option value="${a}" ${a === input.mapping.armAxis ? 'selected' : ''}>${a}</option>`,
        ).join('')}</select>
      </label>
      <label>arm button (pads)
        <select id="p-armbtn">${AXES.map(
          (a) => `<option value="${a}" ${a === input.mapping.armButton ? 'selected' : ''}>${a}</option>`,
        ).join('')}</select>
      </label>`;
    mapDiv.querySelectorAll('.p-axis').forEach((el) =>
      el.addEventListener('change', () => {
        const ch = (el as HTMLSelectElement).dataset.ch as 'roll';
        input.mapping[ch].axis = Number((el as HTMLSelectElement).value);
        input.saveMapping();
      }),
    );
    mapDiv.querySelectorAll('.p-inv').forEach((el) =>
      el.addEventListener('change', () => {
        const ch = (el as HTMLInputElement).dataset.ch as 'roll';
        input.mapping[ch].invert = (el as HTMLInputElement).checked;
        input.saveMapping();
      }),
    );
    document.getElementById('p-armaxis')!.addEventListener('change', (e) => {
      input.mapping.armAxis = Number((e.target as HTMLSelectElement).value);
      input.saveMapping();
    });
    document.getElementById('p-armbtn')!.addEventListener('change', (e) => {
      input.mapping.armButton = Number((e.target as HTMLSelectElement).value);
      input.saveMapping();
    });
  };
  buildMapping();
  document.getElementById('p-preset-radio')!.addEventListener('click', () => {
    input.applyPreset('radio');
    buildMapping();
    toast('radio preset: AETR on axes 0-3, arm switch on axis 4 (CH5)');
  });
  document.getElementById('p-preset-xbox')!.addEventListener('click', () => {
    input.applyPreset('xbox');
    buildMapping();
    toast('xbox preset applied');
  });

  document.getElementById('p-bbl')!.addEventListener('click', () => {
    worker.postMessage({ type: 'download-blackbox' });
  });

  document.getElementById('p-cli-send')!.addEventListener('click', () => {
    const text = (document.getElementById('p-cli') as HTMLTextAreaElement).value;
    if (text.trim()) worker.postMessage({ type: 'cli', text });
  });
}
buildPanel();

// ---------------- worker messages ----------------

worker.onmessage = (e) => {
  const msg = e.data;
  if (msg?.type === 'sim-ready') {
    toast('sim ready — Enter to arm, W for throttle', 4000);
    void loadInitialParams();
  } else if (msg?.type === 'sim-error') {
    fatal(`sim worker failed:\n${msg.error}`);
  } else if (msg?.type === 'status') {
    toast(msg.text);
  } else if (msg?.type === 'params-applied') {
    toast(`params applied: ${msg.changed.join(', ') || '(defaults)'}`);
  } else if (msg?.type === 'cli-output') {
    const out = document.getElementById('cli-out');
    if (out) out.textContent = msg.output.slice(-4000);
  } else if (msg?.type === 'blackbox') {
    const blob = new Blob([msg.data], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = msg.name;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`blackbox: ${msg.name}`);
  } else if (msg?.type === 'telemetry-session') {
    void fetch('/__tuning/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msg.summary),
    })
      .then((r) => r.json())
      .then((r) => r?.file && toast(`telemetry saved: ${r.file}`))
      .catch(() => {});
  }
};

worker.postMessage({ type: 'init', sab });

// ---------------- tuning bridge client ----------------

let lastParams: Record<string, unknown> = {};
function pushParams(params: Record<string, unknown>): void {
  const changed = Object.keys(params).filter(
    (k) => JSON.stringify(params[k]) !== JSON.stringify(lastParams[k]) && !k.startsWith('_'),
  );
  lastParams = params;
  worker.postMessage({ type: 'params', params, changed });
}

async function loadInitialParams(): Promise<void> {
  try {
    const r = await fetch('/__tuning/params');
    const p = await r.json();
    if (p && Object.keys(p).length) pushParams(p);
  } catch {
    /* static build: no tuning server */
  }
}

if (import.meta.hot) {
  import.meta.hot.on('fpvsim:params', (data: Record<string, unknown>) => pushParams(data));
}

// ---------------- pose interpolation + render loop ----------------

const poseA = new Float64Array(POSE_F64.WORDS); // older
const poseB = new Float64Array(POSE_F64.WORDS); // newer
const poseScratch = new Float64Array(POSE_F64.WORDS);
const renderPos = [0, 0, 0];
const renderQuat = [1, 0, 0, 0];
let lastPoseWall = 0;

const telem = new Float32Array(TELEM_F32.WORDS);

let fpsFrames = 0;
let fpsT = performance.now();
let fps = 0;
let lastFrameT = performance.now();

function frame(now = performance.now()): void {
  const dtS = Math.min((now - lastFrameT) / 1000, 0.1);
  lastFrameT = now;

  input.update(dtS);

  // pull newest pose; keep previous for interpolation
  const got = poseReader.read(() => {
    for (let i = 0; i < POSE_F64.WORDS; i++) poseScratch[i] = poseReader.payloadF64[i];
  });
  if (got && poseScratch[POSE_F64.T_VIRTUAL_US] !== poseB[POSE_F64.T_VIRTUAL_US]) {
    poseA.set(poseB);
    poseB.set(poseScratch);
    lastPoseWall = now;
  }

  // interpolate between the two latest worker snapshots (~4 ms apart)
  const span = poseB[POSE_F64.T_VIRTUAL_US] - poseA[POSE_F64.T_VIRTUAL_US];
  let alpha = span > 0 ? (now - lastPoseWall) * 1000 / span : 1;
  alpha = Math.max(0, Math.min(1, alpha));
  for (let i = 0; i < 3; i++) {
    renderPos[i] =
      poseA[POSE_F64.POS_N + i] + (poseB[POSE_F64.POS_N + i] - poseA[POSE_F64.POS_N + i]) * alpha;
  }
  // nlerp quats
  let dot = 0;
  for (let i = 0; i < 4; i++) dot += poseA[POSE_F64.QUAT_W + i] * poseB[POSE_F64.QUAT_W + i];
  const sgn = dot < 0 ? -1 : 1;
  let norm = 0;
  for (let i = 0; i < 4; i++) {
    renderQuat[i] =
      poseA[POSE_F64.QUAT_W + i] + (sgn * poseB[POSE_F64.QUAT_W + i] - poseA[POSE_F64.QUAT_W + i]) * alpha;
    norm += renderQuat[i] * renderQuat[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < 4; i++) renderQuat[i] /= norm;

  renderer.setPoseNED(renderPos, renderQuat);
  renderer.render();

  // HUD
  telemReader.read(() => {
    for (let i = 0; i < TELEM_F32.WORDS; i++) telem[i] = telemReader.payloadF32[i];
  });
  fpsFrames++;
  if (now - fpsT > 500) {
    fps = (fpsFrames * 1000) / (now - fpsT);
    fpsFrames = 0;
    fpsT = now;
  }

  const armed = Atomics.load(ctrl, CTRL_I32.ARMED) === 1;
  const crashed = Atomics.load(ctrl, CTRL_I32.CRASHED) === 1;
  armedBanner.textContent = crashed ? 'CRASHED — press R' : armed ? 'ARMED' : 'DISARMED';
  armedBanner.className = crashed ? 'crashed' : armed ? 'armed' : 'disarmed';

  hudTL.textContent =
    `${telem[TELEM_F32.VBAT].toFixed(1)} V  ${(telem[TELEM_F32.SOC] * 100).toFixed(0)}%  ` +
    `${telem[TELEM_F32.CURRENT].toFixed(0)} A  ${telem[TELEM_F32.MAH].toFixed(0)} mAh\n` +
    `rpm ${[0, 1, 2, 3].map((i) => (telem[TELEM_F32.RPM_0 + i] / 1000).toFixed(1)).join(' ')} k\n` +
    `${(telem[TELEM_F32.SPEED] * 3.6).toFixed(0)} km/h   alt ${telem[TELEM_F32.ALTITUDE].toFixed(1)} m`;

  hudTR.textContent =
    (telem[TELEM_F32.ARMING_FLAGS] ? `arm blocked: 0x${telem[TELEM_F32.ARMING_FLAGS].toString(16)}\n` : '') +
    `${fps.toFixed(0)} fps\n` +
    `physics ${(telem[TELEM_F32.PHYS_HZ] / 1000).toFixed(2)} kHz ` +
    `(${(telem[TELEM_F32.REALTIME_FACTOR] * 100).toFixed(0)}% rt)\n` +
    `${input.gamepadActive ? 'gamepad' : 'keyboard'}`;

  throttleFill.style.height = `${input.throttlePct}%`;

  if (panelOpen) {
    const live = document.getElementById('p-gp-live');
    if (live) {
      live.textContent = input.gamepadId
        ? `${input.gamepadId}\naxes: ${input.gamepadAxes.map((a, i) => `${i}:${a.toFixed(2)}`).join('  ')}\nbuttons down: ${input.gamepadButtons.map((b, i) => (b ? i : null)).filter((x) => x !== null).join(',') || '-'}`
        : 'none detected — focus this tab and move a stick / press a button';
    }
  }
}

function rafLoop(): void {
  frame();
  requestAnimationFrame(rafLoop);
}
requestAnimationFrame(rafLoop);

// rAF is suspended entirely in hidden/embedded tabs; keep input + HUD alive
// at a low rate so the FC keeps receiving RC frames (no failsafe surprises).
setInterval(() => {
  if (performance.now() - lastFrameT > 150) frame();
}, 100);
