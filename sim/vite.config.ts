import { defineConfig, Plugin, ViteDevServer } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { attachMultiplayerRelay } from './multiplayer-relay';

// COOP/COEP headers are required from the first commit: SharedArrayBuffer
// (and therefore the whole FC/physics worker architecture) is unavailable
// without cross-origin isolation. Applied to dev AND preview servers.
const coiHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/**
 * Agent tuning bridge (SPEC.md): watches ../tuning/params.json and pushes
 * changes to the running sim over the Vite WS; persists telemetry sessions
 * POSTed by the sim to ../tuning/telemetry/session-<n>.json.
 */
function tuningBridge(): Plugin {
  const tuningDir = path.resolve(__dirname, '../tuning');
  const paramsPath = path.join(tuningDir, 'params.json');
  const telemetryDir = path.join(tuningDir, 'telemetry');

  function readParams(): object | null {
    try {
      return JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
    } catch {
      return null;
    }
  }

  return {
    name: 'fpvsim-tuning-bridge',
    configureServer(server: ViteDevServer) {
      fs.mkdirSync(telemetryDir, { recursive: true });
      if (!fs.existsSync(paramsPath)) {
        fs.writeFileSync(
          paramsPath,
          JSON.stringify(
            { _comment: 'Partial override of sim/src/physics/params.ts defaults. See tuning/README.md.' },
            null,
            2,
          ) + '\n',
        );
      }

      server.watcher.add(paramsPath);
      let debounce: ReturnType<typeof setTimeout> | null = null;
      server.watcher.on('change', (file) => {
        if (path.resolve(file) !== paramsPath) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          const params = readParams();
          if (params) {
            server.ws.send({ type: 'custom', event: 'fpvsim:params', data: params });
            server.config.logger.info(`[tuning] params.json pushed to sim`);
          } else {
            server.config.logger.warn(`[tuning] params.json is not valid JSON — ignored`);
          }
        }, 60);
      });

      server.middlewares.use('/__tuning/params', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(readParams() ?? {}));
      });

      server.middlewares.use('/__tuning/telemetry', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end();
          return;
        }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          try {
            JSON.parse(body); // validate
            const n =
              fs
                .readdirSync(telemetryDir)
                .filter((f) => f.startsWith('session-'))
                .map((f) => parseInt(f.replace(/\D+/g, ''), 10) || 0)
                .reduce((a, b) => Math.max(a, b), 0) + 1;
            const file = path.join(telemetryDir, `session-${n}.json`);
            fs.writeFileSync(file, body);
            res.end(JSON.stringify({ ok: true, file: `tuning/telemetry/session-${n}.json` }));
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: String(err) }));
          }
        });
      });
    },
  };
}

function multiplayerRelay(): Plugin {
  return {
    name: 'fpvsim-multiplayer-relay',
    configureServer(server: ViteDevServer) {
      if (!server.httpServer) return;
      attachMultiplayerRelay(server.httpServer);
      server.config.logger.info('[multiplayer] room relay available at /__multiplayer');
    },
  };
}

export default defineConfig({
  plugins: [tuningBridge(), multiplayerRelay()],
  server: { headers: coiHeaders },
  preview: { headers: coiHeaders },
  build: { target: 'es2022' },
  worker: { format: 'es' },
});
