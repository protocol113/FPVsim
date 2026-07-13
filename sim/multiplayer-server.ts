import { createServer } from 'node:http';
import { attachMultiplayerRelay } from './multiplayer-relay';

const port = Number(process.env.FPVSIM_MULTIPLAYER_PORT ?? 5174);
const server = createServer((request, response) => {
  if (request.url === '/health') {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true, service: 'fpvsim-multiplayer' }));
    return;
  }
  response.statusCode = 404;
  response.end('Not found');
});

const allowedOrigins = (process.env.FPVSIM_ALLOWED_ORIGINS ?? '')
  .split(',').map((origin) => origin.trim()).filter(Boolean);
const relay = attachMultiplayerRelay(server, '/__multiplayer', { allowedOrigins });
server.listen(port, () => console.log(`[multiplayer] listening on :${port}/__multiplayer`));

const shutdown = (): void => {
  void relay.close().finally(() => server.close(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
