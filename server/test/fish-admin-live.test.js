import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { io as ioc } from 'socket.io-client';
import { prisma } from '../src/db.js';
import { signPlayer, signStaff } from '../src/auth.js';
import { loadFishSettings } from '../src/fish/settings.js';
import { releaseFishSession, flushAllFishSessions } from '../src/fish/wallet.js';
import { attach, getLiveFishSnapshot, shutdownFish } from '../src/fish/rooms.js';
import adminRouter from '../src/routes/admin.js';

async function makeUser(firstName, balanceSantim = 50000, fishPoints = 0) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return prisma.user.create({
    data: {
      telegramId: `fish-live-${suffix}`,
      firstName,
      username: `fl_${suffix}`,
      balance: balanceSantim,
      fishPoints,
    },
  });
}

async function cleanupUser(userId) {
  await releaseFishSession(userId).catch(() => {});
  await prisma.fishCreditRequest.deleteMany({ where: { userId } });
  await prisma.fishTransaction.deleteMany({ where: { userId } });
  await prisma.transaction.deleteMany({ where: { userId } });
  await prisma.user.delete({ where: { id: userId } });
}

test('admin GET /api/admin/fish/live serves live in-session Fish players with zero DB queries', async () => {
  await loadFishSettings();
  const p1 = await makeUser('Abebe', 50000, 120);
  const p2 = await makeUser('Kebede', 50000, 350);

  const app = express();
  app.use('/api/admin', adminRouter);
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Server error' });
  });
  const server = http.createServer(app);
  const io = new SocketServer(server, { transports: ['websocket'] });

  let s1 = null;
  let s2 = null;
  let createdCode = null;

  try {
    await attach(io.of('/fish'));
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const fishUrl = `${baseUrl}/fish`;

    const adminToken = signStaff({ id: 1, role: 'admin' });
    const agentToken = signStaff({ id: 2, role: 'agent', agentId: 1 });
    const playerToken = signPlayer(p1.id);

    // Role checks
    assert.equal((await fetch(`${baseUrl}/api/admin/fish/live`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/fish/live`, { headers: { Authorization: `Bearer ${playerToken}` } })).status,
      401,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/fish/live`, { headers: { Authorization: `Bearer ${agentToken}` } })).status,
      403,
    );

    // Initial empty state
    const emptyRes = await fetch(`${baseUrl}/api/admin/fish/live`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get('cache-control'), 'no-store');
    const emptyBody = await emptyRes.json();
    assert.equal(emptyBody.onlineCount, 0);
    assert.equal(emptyBody.tableCount, 0);
    assert.equal(emptyBody.totalPoints, 0);
    assert.deepEqual(emptyBody.players, []);

    const connectClient = (user) =>
      new Promise((resolve, reject) => {
        const sock = ioc(fishUrl, {
          auth: { token: signPlayer(user.id) },
          transports: ['websocket'],
          reconnection: false,
        });
        sock.once('init', (init) => resolve({ sock, init }));
        sock.once('connect_error', reject);
      });

    const c1 = await connectClient(p1);
    s1 = c1.sock;
    const c2 = await connectClient(p2);
    s2 = c2.sock;

    // P1 creates private table and P2 joins; P2 fires a 10-pt shot (only mutates RAM initially)
    const created = await new Promise((res) => s1.emit('join', { mode: 'create' }, res));
    assert.equal(created.ok, true);
    createdCode = created.code;
    const joined = await new Promise((res) => s2.emit('join', { mode: 'join', code: created.code }, res));
    assert.equal(joined.ok, true);

    const shot = await new Promise((res) =>
      s2.emit(
        'shoot',
        { bet: 10, shotId: 'live-test-1', angle: -Math.PI / 2, bounds: { x0: 0, x1: 1600, y0: 0, y1: 900 }, firedAt: Date.now() },
        res,
      ),
    );
    assert.equal(shot.ok, true);
    assert.equal(shot.balance, 340);

    // Count DB calls during GET /api/admin/fish/live to verify zero DB load
    const origFindUnique = prisma.user.findUnique.bind(prisma.user);
    const origFindMany = prisma.user.findMany.bind(prisma.user);
    const origTx = prisma.$transaction.bind(prisma);
    let dbCalls = 0;
    prisma.user.findUnique = (...args) => {
      dbCalls += 1;
      return origFindUnique(...args);
    };
    prisma.user.findMany = (...args) => {
      dbCalls += 1;
      return origFindMany(...args);
    };
    prisma.$transaction = (...args) => {
      dbCalls += 1;
      return origTx(...args);
    };

    try {
      const liveRes = await fetch(`${baseUrl}/api/admin/fish/live`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(liveRes.status, 200);
      assert.equal(dbCalls, 0, 'Expected GET /api/admin/fish/live to execute 0 DB queries');

      const snap = await liveRes.json();
      assert.equal(snap.onlineCount, 2);
      assert.equal(snap.tableCount, 1);
      assert.equal(snap.totalPoints, 460); // 120 + 340 live RAM points
      assert.equal(snap.players.length, 2);

      // Sorted descending by live points
      assert.equal(snap.players[0].userId, p2.id);
      assert.equal(snap.players[0].name, `Kebede #${p2.id}`);
      assert.equal(snap.players[0].handle, p2.username);
      assert.equal(snap.players[0].points, 340);
      assert.equal(snap.players[0].bet, 10);
      assert.equal(snap.players[0].mode, 'code');
      assert.equal(snap.players[0].tableCode, created.code);

      assert.equal(snap.players[1].userId, p1.id);
      assert.equal(snap.players[1].name, `Abebe #${p1.id}`);
      assert.equal(snap.players[1].handle, p1.username);
      assert.equal(snap.players[1].points, 120);
      assert.equal(snap.players[1].mode, 'code');
      assert.equal(snap.players[1].tableCode, created.code);
    } finally {
      prisma.user.findUnique = origFindUnique;
      prisma.user.findMany = origFindMany;
      prisma.$transaction = origTx;
    }

    // Disconnecting P1 immediately updates snapshot cleanly
    s1.disconnect();
    await new Promise((res) => setTimeout(res, 80));
    const afterLeave = getLiveFishSnapshot();
    assert.equal(afterLeave.onlineCount, 1);
    assert.equal(afterLeave.players[0].userId, p2.id);
  } finally {
    s1?.disconnect();
    s2?.disconnect();
    await shutdownFish();
    await flushAllFishSessions();
    if (createdCode) {
      await prisma.fishLiveTable.deleteMany({ where: { code: createdCode } }).catch(() => {});
    }
    await new Promise((res) =>
      io.close(() => {
        server.closeAllConnections?.();
        server.close();
        res();
      }),
    );
    await cleanupUser(p1.id);
    await cleanupUser(p2.id);
    await prisma.$disconnect();
  }
});
