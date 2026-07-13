import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { attachMultiplayerRelay } from './multiplayer-relay';
import { CommunityTrackCatalog, parseDifficultyFilter } from './community-catalog';
import { parseConfigurationHash, VerifiedLeaderboard } from './verified-leaderboard';

const port = Number(process.env.FPVSIM_MULTIPLAYER_PORT ?? 5174);
const catalogPath = process.env.FPVSIM_CATALOG_PATH
  ?? join(homedir(), '.fpvsim-work', 'community-tracks.json');
const catalog = new CommunityTrackCatalog(await readFile(catalogPath, 'utf8').then(JSON.parse).catch(() => []));
const leaderboardPath = process.env.FPVSIM_LEADERBOARD_PATH
  ?? join(homedir(), '.fpvsim-work', 'verified-leaderboard.json');
const verifiedLeaderboard = new VerifiedLeaderboard(
  await readFile(leaderboardPath, 'utf8').then(JSON.parse).catch(() => []),
);
const publishWindows = new Map<string, { count: number; resetAt: number }>();
function allowPublication(client: string, now = Date.now()): boolean {
  const current = publishWindows.get(client);
  if (!current || current.resetAt <= now) {
    if (publishWindows.size > 2_000) {
      for (const [key, value] of publishWindows) if (value.resetAt <= now) publishWindows.delete(key);
    }
    publishWindows.set(client, { count: 1, resetAt: now + 3_600_000 }); return true;
  }
  if (current.count >= 20) return false;
  current.count++; return true;
}
let persistChain = Promise.resolve();
function persistCatalog(): void {
  persistChain = persistChain.then(async () => {
    await mkdir(dirname(catalogPath), { recursive: true });
    const temporary = `${catalogPath}.tmp`;
    await writeFile(temporary, JSON.stringify(catalog.snapshot()), 'utf8');
    await rename(temporary, catalogPath);
  }).catch((error) => console.error('[catalog] persist failed', error));
}
function persistLeaderboard(): void {
  persistChain = persistChain.then(async () => {
    await mkdir(dirname(leaderboardPath), { recursive: true });
    const temporary = `${leaderboardPath}.tmp`;
    await writeFile(temporary, JSON.stringify(verifiedLeaderboard.snapshot()), 'utf8');
    await rename(temporary, leaderboardPath);
  }).catch((error) => console.error('[leaderboard] persist failed', error));
}

const allowedOrigins = (process.env.FPVSIM_ALLOWED_ORIGINS ?? '')
  .split(',').map((origin) => origin.trim()).filter(Boolean);

const server = createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (origin && (!allowedOrigins.length || allowedOrigins.includes(origin))) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
  }
  response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (request.method === 'OPTIONS') {
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.statusCode = 204; response.end(); return;
  }
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  if (request.url === '/health') {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true, service: 'fpvsim-multiplayer' }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/tracks') {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ tracks: catalog.list(
      url.searchParams.get('q') ?? '', parseDifficultyFilter(url.searchParams.get('difficulty')),
    ) }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/leaderboard') {
    const hash = parseConfigurationHash(url.searchParams.get('configurationHash'));
    response.setHeader('Content-Type', 'application/json');
    if (!hash) {
      response.statusCode = 400; response.end(JSON.stringify({ error: 'Valid configurationHash required' })); return;
    }
    response.end(JSON.stringify({ records: verifiedLeaderboard.list(hash) }));
    return;
  }
  if (request.method === 'GET' && /^\/api\/tracks\/[a-f0-9]{24}$/.test(url.pathname)) {
    const track = catalog.get(url.pathname.slice('/api/tracks/'.length));
    if (!track) { response.statusCode = 404; response.end('Track not found'); return; }
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(track)); return;
  }
  if (request.method === 'POST' && url.pathname === '/api/tracks') {
    if (!allowPublication(request.socket.remoteAddress ?? 'unknown')) {
      response.statusCode = 429; response.setHeader('Retry-After', '3600');
      response.end(JSON.stringify({ error: 'publish rate limit reached' })); return;
    }
    try {
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk); bytes += buffer.length;
        if (bytes > 2_000_000) throw new Error('request too large');
        chunks.push(buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const record = catalog.publish(body.track, body.author);
      persistCatalog();
      response.statusCode = 201; response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ track: catalog.describe(record.id) }));
    } catch (error) {
      response.statusCode = 400; response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid publication' }));
    }
    return;
  }
  response.statusCode = 404;
  response.end('Not found');
});
const relay = attachMultiplayerRelay(server, '/__multiplayer', {
  allowedOrigins,
  onVerifiedHeat: (heat) => {
    if (verifiedLeaderboard.recordHeat(heat)) persistLeaderboard();
  },
});
server.listen(port, () => console.log(`[multiplayer] listening on :${port}/__multiplayer`));

const shutdown = (): void => {
  void relay.close().then(() => persistChain).finally(() => server.close(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
