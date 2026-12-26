import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Server as SocketServer } from 'socket.io';
import { prisma } from './db.js';
import { authConfig, verifyToken } from './auth.js';
import { asyncHandler } from './util.js';
import { loadSettings } from './settings.js';
import { retryPendingReceiptDeposits } from './receipt-deposits.js';
import { setIO } from './realtime.js';
import { getPublicState, getStateForUser, startEngine } from './engine.js';
import { startTelegramBot, stopTelegramBot } from './telegram.js';
import { UPLOADS_DIR, WEB_DIST } from './paths.js';
import authRouter from './routes/auth.js';
import playerRouter from './routes/player.js';
import adminRouter from './routes/admin.js';
import agentRouter from './routes/agent.js';
import relayRouter from './routes/relay.js';
import fishRouter from './fish/routes.js';
import { attach as attachFish, shutdownFish } from './fish/rooms.js';
import { loadFishSettings } from './fish/settings.js';
import { relayConfigured, startRelayMonitor } from './relay.js';
import { sendAdminAlert } from './alerts.js';
import { assetCacheControl, gzipBuildAssets, gzipJson } from './static-assets.js';

const PORT = Number(process.env.PORT || 4000);
const corsOrigins = String(process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const app = express();
app.set('trust proxy', 1);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false,
  }),
);
app.use(cors({ origin: corsOrigins.length ? corsOrigins : true }));
app.use(express.json({ limit: '1mb' }));
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));

// Health check reports database readiness, not just that the process answers.
// A deploy only goes live after `scripts/startup.mjs` has applied migrations and
// seeded, so a reachable database here means the app can actually serve. The
// result is cached briefly so a monitor pinging every minute is cheap.
let healthDbUp = false;
let healthCheckedAt = 0;
const HEALTH_CACHE_MS = 5000;
app.get('/api/health', async (_req, res) => {
  if (Date.now() - healthCheckedAt > HEALTH_CACHE_MS) {
    try {
      await prisma.$queryRawUnsafe('SELECT 1');
      healthDbUp = true;
    } catch (err) {
      healthDbUp = false;
      console.warn(`[health] database unreachable: ${err.message}`);
    }
    healthCheckedAt = Date.now();
  }
  res.status(healthDbUp ? 200 : 503).json({
    ok: healthDbUp,
    db: healthDbUp ? 'up' : 'down',
    time: new Date().toISOString(),
  });
});
app.get(
  '/api/voice-files',
  asyncHandler(async (_req, res) => {
    const files = await prisma.voiceFile.findMany({ where: { isActive: true }, orderBy: { key: 'asc' } });
    res.json(files);
  }),
);

app.use('/api', gzipJson());
app.use('/api/auth', authRouter);
app.use('/api/admin', adminRouter);
app.use('/api/agent', agentRouter);
// Before the player router, which requires a player login for everything under /api.
app.use('/api/relay', relayRouter);
app.use('/api/fish', fishRouter);
app.use('/api', playerRouter);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Endpoint not found' }));

// Fish game static client. It is same-origin with the Mini App and uses the
// player's Bingo token, so no separate Fish login is needed.
const FISH_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fish-public');
app.use(
  '/fish',
  express.static(FISH_PUBLIC_DIR, {
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=86400');
    },
  }),
);
app.get(['/fish', '/fish/'], (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(FISH_PUBLIC_DIR, 'game.html'));
});
app.use('/fish', (_req, res) => res.status(404).end());

const hasWebBuild = fs.existsSync(path.join(WEB_DIST, 'index.html'));
if (hasWebBuild) {
  app.use(gzipBuildAssets(WEB_DIST));
  app.use(
    express.static(WEB_DIST, {
      setHeaders: (res, filePath) => {
        res.setHeader('Cache-Control', assetCacheControl(filePath));
        res.setHeader('Vary', 'Accept-Encoding');
      },
    }),
  );
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/uploads') ||
      req.path.startsWith('/socket.io') ||
      req.path === '/fish' ||
      req.path.startsWith('/fish/')
    ) {
      return next();
    }
    res.set('Cache-Control', 'no-cache');
    return res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
}

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || (err.name === 'MulterError' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});

const server = http.createServer(app);
const io = new SocketServer(server, {
  cors: { origin: corsOrigins.length ? corsOrigins : true },
  // Tuned for 500+ concurrent Telegram players: raw WebSocket frames, no
  // per-message deflate (CPU on phones is the bottleneck), longer ping window
  // and short connection recovery after a mobile network blip.
  serveClient: false,
  transports: ['websocket', 'polling'],
  perMessageDeflate: false,
  httpCompression: false,
  maxHttpBufferSize: 1e6,
  pingInterval: 25000,
  pingTimeout: 20000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: true,
  },
});
setIO(io);

io.use((socket, next) => {
  const payload = verifyToken(socket.handshake.auth?.token);
  if (!payload || payload.kind !== 'player') return next(new Error('unauthorized'));
  socket.data.userId = payload.uid;
  next();
});

io.on('connection', (socket) => {
  const { userId } = socket.data;
  socket.join(`user:${userId}`);
  socket.emit('state', getStateForUser(userId));
});

async function main() {
  await loadSettings();
  await loadFishSettings();
  await attachFish(io.of('/fish'));
  await startEngine();

  // Receipt pages lag behind the payment, so pending deposits are re-checked in
  // the background before an admin has to look at them.
  const retryTimer = setInterval(async () => {
    try {
      const result = await retryPendingReceiptDeposits({ limit: 10 });
      if (result.checked) {
        console.log(
          `[deposits] auto re-check: ${result.checked} checked, ${result.credited} credited, ${result.rescheduled} rescheduled, ${result.exhausted} to manual review`,
        );
      }
    } catch (err) {
      console.error('[deposits] auto re-check failed', err.message);
    }
  }, Math.max(10_000, Number(process.env.RECEIPT_RETRY_INTERVAL_MS || 60_000)));
  retryTimer.unref?.();

  startTelegramBot();
  if (relayConfigured()) {
    startRelayMonitor((text) => sendAdminAlert(text));
    console.log('[relay] receipt relay enabled; waiting for the phone to connect');
  }

  server.listen(PORT, () => {
    console.log(`[server] listening on http://localhost:${PORT}`);
    console.log(`[server] dev mode: ${authConfig.DEV_MODE}, telegram token: ${authConfig.hasBotToken ? 'set' : 'missing'}`);
    console.log(`[server] serving web build: ${hasWebBuild ? WEB_DIST : 'no (run npm run build)'}`);
  });
}

async function shutdown() {
  stopTelegramBot();
  server.close();
  await shutdownFish().catch((err) => console.error('[fish] shutdown flush error:', err));
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(async (err) => {
  console.error('[server] failed to start', err);
  await prisma.$disconnect();
  process.exit(1);
});

export { app, server, getPublicState };
