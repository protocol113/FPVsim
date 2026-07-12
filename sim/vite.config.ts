import { defineConfig } from 'vite';

// COOP/COEP headers are required from the first commit: SharedArrayBuffer
// (and therefore the whole FC/physics worker architecture) is unavailable
// without cross-origin isolation. Applied to dev AND preview servers.
const coiHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: coiHeaders },
  preview: { headers: coiHeaders },
  build: { target: 'es2022' },
  worker: { format: 'es' },
});
