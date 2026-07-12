/**
 * Sim worker — hosts Betaflight SITL (WASM) and the physics loop, co-located
 * per SPEC.md (lockstep makes co-location natural).
 *
 * Phase 0: stub that acknowledges the SAB handshake and reports alive.
 * Phase 1 adds the SITL WASM module; Phase 2 adds the physics loop.
 */
import { CTRL_I32 } from '../sab/layout';

let ctrl: Int32Array | null = null;

self.onmessage = (e: MessageEvent) => {
  const msg = e.data;
  if (msg?.type === 'init' && msg.sab instanceof SharedArrayBuffer) {
    ctrl = new Int32Array(msg.sab, 0, 16);
    Atomics.store(ctrl, CTRL_I32.RUN, 1);
    (self as unknown as Worker).postMessage({ type: 'ready' });
  }
};
