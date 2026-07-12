/**
 * Sim worker — hosts Betaflight SITL (WASM) and the physics loop, co-located
 * per SPEC.md (lockstep makes co-location natural).
 *
 * Phase 1: boots SITL in-browser, runs a 1-virtual-second lockstep benchmark,
 * reports to the main thread. Phase 2 adds the physics loop.
 */
import { CTRL_I32 } from '../sab/layout';
import { Betaflight, StateIndex } from '../fc/betaflight';

let ctrl: Int32Array | null = null;

async function bootSITL(): Promise<void> {
  // served from public/bf/ — same origin, COEP-safe. URL built at runtime so
  // Vite's import analysis doesn't try to bundle a /public asset.
  const bfUrl = new URL('/bf/bf_sitl.mjs', self.location.origin).href;
  const factory = (await import(/* @vite-ignore */ bfUrl)).default;
  const bf = await Betaflight.create(factory, {
    onPrint: () => {},
    onPrintErr: (t) => console.warn('[bf!]', t),
  });

  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;

  const t0 = performance.now();
  for (let i = 0; i < 8000; i++) {
    bf.step(125);
    if (ctrl) Atomics.add(ctrl, CTRL_I32.FC_STEP_COUNT, 1);
  }
  const wallMs = performance.now() - t0;

  (self as unknown as Worker).postMessage({
    type: 'sitl-ready',
    armed: bf.armed,
    virtualSecPerWallSec: 1000 / wallMs,
    micros: bf.microsVirtual,
  });
}

self.onmessage = (e: MessageEvent) => {
  const msg = e.data;
  if (msg?.type === 'init' && msg.sab instanceof SharedArrayBuffer) {
    ctrl = new Int32Array(msg.sab, 0, 16);
    Atomics.store(ctrl, CTRL_I32.RUN, 1);
    (self as unknown as Worker).postMessage({ type: 'ready' });
    bootSITL().catch((err) => {
      (self as unknown as Worker).postMessage({ type: 'sitl-error', error: String(err) });
    });
  }
};
