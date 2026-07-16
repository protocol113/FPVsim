import { defineConfig, Plugin, ViteDevServer } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { attachMultiplayerRelay } from './multiplayer-relay';
import { CommunityTrackCatalog, parseDifficultyFilter } from './community-catalog';
import { parseConfigurationHash, VerifiedLeaderboard } from './verified-leaderboard';
import { findVelocidroneDatabases, getVelocidroneTrack, listVelocidroneTracks } from './velocidrone-library';
import { gamepadStorePath, loadGamepadStore, saveGamepadStore } from './gamepad-store';
import { physicsExperimentBridge } from './physics-experiment-server';

const leaderboardPath = process.env.FPVSIM_LEADERBOARD_PATH
  ?? path.join(os.homedir(), '.fpvsim-work', 'verified-leaderboard.json');
let storedLeaderboard: unknown = [];
try { storedLeaderboard = JSON.parse(fs.readFileSync(leaderboardPath, 'utf8')); } catch { /* new leaderboard */ }
const verifiedLeaderboard = new VerifiedLeaderboard(storedLeaderboard);
function persistLeaderboard(): void {
  fs.mkdirSync(path.dirname(leaderboardPath), { recursive: true });
  const temporary = `${leaderboardPath}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(verifiedLeaderboard.snapshot()));
  fs.renameSync(temporary, leaderboardPath);
}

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
  const blackboxDir = path.join(telemetryDir, 'blackbox');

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
      fs.mkdirSync(blackboxDir, { recursive: true });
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

      server.middlewares.use('/__tuning/blackbox', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end();
          return;
        }
        const url = new URL(req.url ?? '/', 'http://localhost');
        const streamId = url.searchParams.get('stream') ?? '';
        const sourceId = url.searchParams.get('source') ?? '';
        const sourceName = url.searchParams.get('name') ?? '';
        const offset = Number(url.searchParams.get('offset'));
        const reportedSize = Number(url.searchParams.get('size'));
        const final = url.searchParams.get('final') === '1';
        if (!/^[a-zA-Z0-9_-]{1,120}$/.test(streamId)
          || !/^[a-zA-Z0-9_-]{1,80}$/.test(sourceId)
          || !/^LOG\d{5}\.BF(?:L)?$/.test(sourceName)
          || !Number.isSafeInteger(offset) || offset < 0
          || !Number.isSafeInteger(reportedSize) || reportedSize < offset) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: 'invalid Blackbox stream metadata' }));
          return;
        }
        const chunks: Buffer[] = [];
        let byteLength = 0;
        req.on('data', (chunk: Buffer) => {
          byteLength += chunk.length;
          if (byteLength <= 4 * 1024 * 1024) chunks.push(chunk);
        });
        req.on('end', () => {
          try {
            if (byteLength > 4 * 1024 * 1024) throw new Error('Blackbox chunk exceeds 4 MiB');
            const data = Buffer.concat(chunks);
            if (offset + data.length !== reportedSize) throw new Error('Blackbox chunk size mismatch');
            const file = path.join(blackboxDir, `blackbox-${streamId}.BF`);
            const existingSize = fs.existsSync(file) ? fs.statSync(file).size : 0;
            if (offset === 0) fs.writeFileSync(file, data);
            else {
              if (existingSize !== offset) throw new Error(`Blackbox stream offset mismatch: ${existingSize} != ${offset}`);
              fs.appendFileSync(file, data);
            }
            let summary: unknown = null;
            const summaryHeader = req.headers['x-fpvsim-blackbox-summary'];
            if (typeof summaryHeader === 'string' && summaryHeader.length <= 16_384) {
              try { summary = JSON.parse(summaryHeader); } catch { /* preserve raw log even if summary is malformed */ }
            }
            const metadataFile = path.join(blackboxDir, `blackbox-${streamId}.jsonl`);
            fs.appendFileSync(metadataFile, `${JSON.stringify({
              at: new Date().toISOString(), sourceId, sourceName, offset,
              bytes: data.length, size: reportedSize, final, summary,
            })}\n`);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
              ok: true,
              file: `tuning/telemetry/blackbox/${path.basename(file)}`,
              metadata: `tuning/telemetry/blackbox/${path.basename(metadataFile)}`,
              bytes: reportedSize,
              final,
            }));
          } catch (error) {
            res.statusCode = 409;
            res.end(JSON.stringify({ ok: false, error: String(error) }));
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
      attachMultiplayerRelay(server.httpServer, '/__multiplayer', {
        onVerifiedHeat: (heat) => {
          if (verifiedLeaderboard.recordHeat(heat)) persistLeaderboard();
        },
      });
      server.config.logger.info('[multiplayer] room relay available at /__multiplayer');
    },
  };
}

function communityCatalog(): Plugin {
  const catalogPath = process.env.FPVSIM_CATALOG_PATH
    ?? path.join(os.homedir(), '.fpvsim-work', 'community-tracks.json');
  let stored: unknown = [];
  try { stored = JSON.parse(fs.readFileSync(catalogPath, 'utf8')); } catch { /* new catalog */ }
  const catalog = new CommunityTrackCatalog(stored);
  const persist = (): void => {
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    const temporary = `${catalogPath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(catalog.snapshot()));
    fs.renameSync(temporary, catalogPath);
  };
  return {
    name: 'fpvsim-community-catalog',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/api/tracks')) { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && url.pathname === '/api/tracks') {
          res.end(JSON.stringify({ tracks: catalog.list(
            url.searchParams.get('q') ?? '', parseDifficultyFilter(url.searchParams.get('difficulty')),
          ) })); return;
        }
        if (req.method === 'GET' && /^\/api\/tracks\/[a-f0-9]{24}$/.test(url.pathname)) {
          const track = catalog.get(url.pathname.slice('/api/tracks/'.length));
          if (!track) { res.statusCode = 404; res.end(JSON.stringify({ error: 'Track not found' })); return; }
          res.end(JSON.stringify(track)); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/tracks') {
          let body = '', bytes = 0, rejected = false;
          req.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > 2_000_000) { rejected = true; return; }
            body += chunk;
          });
          req.on('end', () => {
            try {
              if (rejected) throw new Error('request too large');
              const parsed = JSON.parse(body);
              const record = catalog.publish(parsed.track, parsed.author);
              persist(); res.statusCode = 201;
              res.end(JSON.stringify({ track: catalog.describe(record.id) }));
            } catch (error) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid publication' }));
            }
          });
          return;
        }
        res.statusCode = 404; res.end(JSON.stringify({ error: 'Not found' }));
      });
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/api/leaderboard') { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        const hash = parseConfigurationHash(url.searchParams.get('configurationHash'));
        if (req.method !== 'GET' || !hash) {
          res.statusCode = 400; res.end(JSON.stringify({ error: 'Valid configurationHash required' })); return;
        }
        res.end(JSON.stringify({ records: verifiedLeaderboard.list(hash) }));
      });
      server.config.logger.info('[community] track catalog available at /api/tracks');
      server.config.logger.info('[leaderboard] relay-verified records available at /api/leaderboard');
    },
  };
}

/**
 * Local VelociDrone library (dev server only): lists plaintext tracks
 * straight out of the installed client's SQLite databases so the editor can
 * import without a manual export. Read-only; encrypted tracks never appear.
 */
function velocidroneLibrary(): Plugin {
  return {
    name: 'fpvsim-velocidrone-library',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/__velocidrone/')) { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (req.method !== 'GET') { res.statusCode = 405; res.end(JSON.stringify({ error: 'GET only' })); return; }
        try {
          if (url.pathname === '/__velocidrone/tracks') {
            res.end(JSON.stringify({ tracks: listVelocidroneTracks() }));
            return;
          }
          if (url.pathname === '/__velocidrone/track') {
            const entry = getVelocidroneTrack(
              url.searchParams.get('db') ?? '', Number(url.searchParams.get('id')),
            );
            if (!entry) { res.statusCode = 404; res.end(JSON.stringify({ error: 'Track not found' })); return; }
            res.end(JSON.stringify(entry));
            return;
          }
          res.statusCode = 404; res.end(JSON.stringify({ error: 'Not found' }));
        } catch (error) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'VelociDrone library error' }));
        }
      });
      const databases = findVelocidroneDatabases();
      server.config.logger.info(databases.length
        ? `[velocidrone] local library available at /__velocidrone/tracks (${databases.length} database${databases.length === 1 ? '' : 's'})`
        : '[velocidrone] no local VelociDrone install found — library endpoint idle');
    },
  };
}

/**
 * VelociDrone asset streaming (dev server only): the full ~500 MB GLB
 * library stays in the FPV Track Editor app's folder; anything not copied
 * into sim/public/velo is streamed from there on demand (files are named
 * `_<PrefabName>.glb` at the source). Static builds carry only the copied
 * subset in public/velo.
 */
function veloAssets(): Plugin {
  const assetDir = process.env.FPVSIM_VELO_ASSETS
    ?? '/Volumes/BERNIES DRIVE/Dev/FPV Track Editor/fpv-track-editor-app/public/Assets/PrefabHierarchyObject';
  return {
    name: 'fpvsim-velo-assets',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/velo/')) { next(); return; }
        const base = path.basename(decodeURIComponent(url.pathname));
        if (!/^[A-Za-z0-9 _.-]+\.glb$/.test(base) || base.includes('..')) { next(); return; }
        if (fs.existsSync(path.join(__dirname, 'public', 'velo', base))) { next(); return; }
        const external = path.join(assetDir, `_${base}`);
        if (!fs.existsSync(external)) { res.statusCode = 404; res.end(); return; }
        res.setHeader('Content-Type', 'model/gltf-binary');
        res.setHeader('Cache-Control', 'max-age=3600');
        fs.createReadStream(external).pipe(res);
      });
      server.config.logger.info(fs.existsSync(assetDir)
        ? `[velo-assets] streaming GLB library from ${assetDir}`
        : `[velo-assets] asset library missing at ${assetDir} — only bundled GLBs available`);
    },
  };
}

/**
 * Machine-wide controller calibration (dev server only): localStorage is
 * per-origin, so each dev-server port would demand a fresh stick
 * calibration. This endpoint shares one file-backed store across them all.
 */
function gamepadSync(): Plugin {
  return {
    name: 'fpvsim-gamepad-sync',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/__gamepad/profiles') { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET') {
          res.end(JSON.stringify(loadGamepadStore()));
          return;
        }
        if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ error: 'GET or POST' })); return; }
        let body = '', bytes = 0, rejected = false;
        req.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 300_000) { rejected = true; return; }
          body += chunk;
        });
        req.on('end', () => {
          try {
            if (rejected) throw new Error('calibration payload too large');
            const stored = saveGamepadStore(JSON.parse(body));
            if (!stored) throw new Error('invalid calibration store');
            res.end(JSON.stringify(stored));
          } catch (error) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid calibration store' }));
          }
        });
      });
      server.config.logger.info(`[gamepad] shared calibration store at ${gamepadStorePath()}`);
    },
  };
}

export default defineConfig({
  plugins: [
    tuningBridge(), physicsExperimentBridge(), multiplayerRelay(), communityCatalog(),
    velocidroneLibrary(), gamepadSync(), veloAssets(),
  ],
  // fs.allow: the shared design system (tokens/fonts) lives in ../design at the
  // repo root — one source of truth for mockups and app. Without this the dev
  // server 403s the /@fs/ font URLs (production builds bundle them normally).
  server: { headers: coiHeaders, fs: { allow: [path.resolve(__dirname, '..')] } },
  preview: { headers: coiHeaders },
  build: { target: 'es2022' },
  worker: { format: 'es' },
});
