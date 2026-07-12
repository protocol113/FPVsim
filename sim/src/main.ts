/**
 * Main thread: orchestration, cross-origin-isolation check, hello scene.
 * Gamepad polling / UI arrive in Phase 3.
 */
import * as THREE from 'three';
import { createSAB, CTRL_I32 } from './sab/layout';

function fatal(message: string): never {
  const el = document.getElementById('fatal')!;
  el.style.display = 'grid';
  el.textContent = `FATAL\n\n${message}`;
  throw new Error(message);
}

// ---- Gate: cross-origin isolation (SPEC non-negotiable #6) ----
if (!crossOriginIsolated) {
  fatal(
    'crossOriginIsolated === false.\n' +
      'SharedArrayBuffer is unavailable, so the FC/physics workers cannot run.\n' +
      'Serve with COOP: same-origin and COEP: require-corp (vite.config.ts sets ' +
      'these; if you are behind a proxy or static host, fix the headers there).',
  );
}

const hud = document.getElementById('hud')!;
hud.textContent = 'crossOriginIsolated: true';

// ---- SAB handshake with the sim worker (stub in Phase 0) ----
const sab = createSAB();
const ctrl = new Int32Array(sab, 0, 16);
const simWorker = new Worker(new URL('./workers/sim.worker.ts', import.meta.url), {
  type: 'module',
});
simWorker.onmessage = (e) => {
  if (e.data?.type === 'ready') {
    hud.textContent += ` | sim worker: ready (RUN=${Atomics.load(ctrl, CTRL_I32.RUN)})`;
  } else if (e.data?.type === 'sitl-ready') {
    hud.textContent += ` | SITL: booted, ${e.data.virtualSecPerWallSec.toFixed(0)}x real-time @8kHz`;
  } else if (e.data?.type === 'sitl-error') {
    hud.textContent += ` | SITL ERROR: ${e.data.error}`;
  }
};
simWorker.postMessage({ type: 'init', sab });

// ---- Three.js hello scene: ground grid + a gate + orbiting camera ----
const app = document.getElementById('app')!;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b5d8);
scene.fog = new THREE.Fog(0x87b5d8, 80, 300);

const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 500);

const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x3a4a30, 1.2);
scene.add(hemi);

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(400, 400),
  new THREE.MeshLambertMaterial({ color: 0x4a6b3a }),
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);
scene.add(new THREE.GridHelper(400, 80, 0x304828, 0x304828));

// one placeholder gate so there is something 3D to look at
const gate = new THREE.Mesh(
  new THREE.TorusGeometry(2.5, 0.15, 8, 24),
  new THREE.MeshLambertMaterial({ color: 0xff5522 }),
);
gate.position.set(0, 3, -10);
scene.add(gate);

let frames = 0;
let lastFpsT = performance.now();
function frame(t: number) {
  const a = t * 0.0003;
  camera.position.set(Math.sin(a) * 18, 6, Math.cos(a) * 18);
  camera.lookAt(0, 2, 0);
  renderer.render(scene, camera);
  frames++;
  const now = performance.now();
  if (now - lastFpsT > 1000) {
    hud.textContent = hud.textContent.replace(/ \| \d+ fps$/, '') + ` | ${frames} fps`;
    frames = 0;
    lastFpsT = now;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
