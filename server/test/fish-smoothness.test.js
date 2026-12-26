import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Server as SocketServer } from 'socket.io';
import { io as ioc } from 'socket.io-client';
import { prisma } from '../src/db.js';
import { signPlayer } from '../src/auth.js';
import { loadFishSettings } from '../src/fish/settings.js';
import {
  acquireFishSession,
  releaseFishSession,
  flushUserFishSession,
  sessionBet,
  sessionWin,
  getLiveFishPoints,
  creditFishIn,
  creditFishOut,
} from '../src/fish/wallet.js';
import { attach, shutdownFish } from '../src/fish/rooms.js';
import { CANNON, pointAt, localOf, onShooterScreen } from '../src/fish/paths.js';

async function makeUser(balanceSantim = 50000, fishPoints = 0) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return prisma.user.create({
    data: {
      telegramId: `fish-test-${suffix}`,
      firstName: 'FishTester',
      username: `ft_${suffix}`,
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

test('fish session ledger processes rapid bets/wins synchronously and flushes exact batch rows', async () => {
  const user = await makeUser(10000, 200);
  try {
    const init = await acquireFishSession(user.id);
    assert.equal(init.fishPoints, 200);

    const t0 = performance.now();
    for (let i = 0; i < 15; i++) {
      const b = sessionBet(user.id, 5);
      assert.equal(b.ok, true);
    }
    const w1 = sessionWin(user.id, 25, 'Golden catch');
    const w2 = sessionWin(user.id, 10, 'Clown catch');
    const elapsedMs = performance.now() - t0;

    assert.equal(elapsedMs < 30, true, `Expected synchronous execution, took ${elapsedMs}ms`);
    assert.equal(w1, 150);
    assert.equal(w2, 160);
    assert.equal(getLiveFishPoints(user.id), 160);

    await flushUserFishSession(user.id);
    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(dbUser.fishPoints, 160);

    const txs = await prisma.fishTransaction.findMany({
      where: { userId: user.id },
      orderBy: { id: 'asc' },
    });
    assert.equal(txs.length, 17);
    assert.equal(txs[14].type, 'bet');
    assert.equal(txs[14].balanceAfter, 125);
    assert.equal(txs[15].type, 'win');
    assert.equal(txs[15].balanceAfter, 150);
    assert.equal(txs[16].type, 'win');
    assert.equal(txs[16].balanceAfter, 160);
  } finally {
    await cleanupUser(user.id);
  }
});

test('creditFishOut flushes pending wins first and idempotent credit replay preserves subsequent bets', async () => {
  const user = await makeUser(50000, 150);
  try {
    await acquireFishSession(user.id);
    // Win +100 in memory only (not flushed yet) -> total available = 250
    sessionWin(user.id, 100, 'Buffered win');
    assert.equal(getLiveFishPoints(user.id), 250);

    // Moving 200 ETB out flushes buffered +100 first so DB passes fishPoints >= 200
    const out = await creditFishOut(user.id, 200, `out-${Date.now()}`);
    assert.equal(out.fishPoints, 50);
    assert.equal(out.balance, 70000);
    assert.equal(out.replayed, false);

    // Move +100 back in with idempotency key -> fishPoints = 150
    const inKey = `in-idem-${Date.now()}`;
    const inc = await creditFishIn(user.id, 100, inKey);
    assert.equal(inc.fishPoints, 150);
    assert.equal(inc.balance, 60000);

    // Spend 20 after adding -> live available = 130
    const bet = sessionBet(user.id, 20);
    assert.equal(bet.ok, true);
    assert.equal(bet.balance, 130);

    // Replay the exact same credit-in request -> must NOT reset live available back to 150
    const replay = await creditFishIn(user.id, 100, inKey);
    assert.equal(replay.replayed, true);
    assert.equal(getLiveFishPoints(user.id), 130);

    await flushUserFishSession(user.id);
    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(dbUser.fishPoints, 130);
    assert.equal(dbUser.balance, 60000);
  } finally {
    await cleanupUser(user.id);
  }
});

test('socket shoot and hit emit shotId cleanly with immediate callbacks and refund unhit shots on disconnect', async () => {
  await loadFishSettings();
  const p1 = await makeUser(10000, 200);
  const p2 = await makeUser(10000, 200);
  const server = http.createServer();
  const io = new SocketServer(server, { transports: ['websocket'] });

  let s1 = null;
  let s2 = null;
  let createdCode = null;
  try {
    await attach(io.of('/fish'));
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/fish`;

    const connectClient = (user) => new Promise((resolve, reject) => {
      const sock = ioc(url, {
        auth: { token: signPlayer(user.id) },
        transports: ['websocket'],
        reconnection: false,
      });
      sock.once('init', (initData) => resolve({ sock, initData }));
      sock.once('connect_error', reject);
    });

    const c1 = await connectClient(p1);
    const c2 = await connectClient(p2);
    s1 = c1.sock;
    s2 = c2.sock;

    // Capture the `table` snapshot emitted when P1 creates the private table
    const tablePromise = new Promise((res) => s1.once('table', res));
    const created = await new Promise((res) => s1.emit('join', { mode: 'create' }, res));
    assert.equal(created.ok, true);
    createdCode = created.code;
    const tableState = await tablePromise;
    const joined = await new Promise((res) => s2.emit('join', { mode: 'join', code: created.code }, res));
    assert.equal(joined.ok, true);

    const p2Shots = [];
    const p2HitFx = [];
    s2.on('shot', (d) => p2Shots.push(d));
    s2.on('hitfx', (d) => p2HitFx.push(d));

    const fishList = tableState.fishes;
    let targetFish = null;
    let hitPos = null;
    const nowMs = Date.now();
    for (const f of fishList) {
      const u = (nowMs + 250 - f.bornAt) / f.duration;
      if (u <= 0.1 || u >= 0.85) continue;
      const pos = pointAt(f.path, u);
      const lp = localOf(pos, 0);
      if (onShooterScreen(pos, 0) && lp.y > 80 && lp.y < CANNON.y - 120 && lp.x > 120 && lp.x < 1480) {
        targetFish = f;
        hitPos = lp;
        break;
      }
    }
    assert.ok(targetFish && hitPos, 'Expected an on-screen fish to shoot at');

    const bounds = { x0: 0, x1: 1600, y0: 0, y1: 900 };
    const angle = Math.atan2(hitPos.y - CANNON.y, hitPos.x - CANNON.x);
    const shotId1 = 'test-shot-hit-1';
    const tShoot = performance.now();
    const shootAck = await new Promise((res) =>
      s1.emit('shoot', { bet: 2, shotId: shotId1, angle, bounds, firedAt: Date.now() }, res),
    );
    const shootRtt = performance.now() - tShoot;
    assert.equal(shootAck.ok, true);
    assert.equal(shootAck.balance, 198);
    assert.equal(shootRtt < 150, true, `Expected immediate shoot ack, took ${shootRtt}ms`);

    // Simulate travel time so checkBouncedRay distance passes cleanly
    await new Promise((r) => setTimeout(r, 250));
    const tHit = performance.now();
    const hitAck = await new Promise((res) =>
      s1.emit('hit', { shotId: shotId1, fishId: targetFish.id, hitAt: Date.now() }, res),
    );
    const hitRtt = performance.now() - tHit;
    assert.equal(hitRtt < 150, true, `Expected immediate hit ack, took ${hitRtt}ms`);
    assert.equal(typeof hitAck.kill, 'boolean');
    assert.notEqual(hitAck.gone, true, 'Target fish hit should validate against ray cleanly');

    // Second shot remains unhit until disconnect -> must refund cleanly
    const shotId2 = 'test-shot-miss-2';
    const shootAck2 = await new Promise((res) =>
      s1.emit('shoot', { bet: 10, shotId: shotId2, angle: -Math.PI / 2, bounds, firedAt: Date.now() }, res),
    );
    assert.equal(shootAck2.ok, true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(p2Shots.some((s) => s.shotId === shotId1), true);
    assert.equal(p2Shots.some((s) => s.shotId === shotId2), true);
    assert.equal(p2HitFx.some((h) => h.shotId === shotId1), true);

    const expectedAfterDisconnect = (hitAck.kill ? hitAck.balance - 10 : 188) + 10;

    s1.disconnect();
    s2.disconnect();
    await new Promise((r) => setTimeout(r, 150));
    await flushUserFishSession(p1.id);

    const freshP1 = await prisma.user.findUnique({ where: { id: p1.id } });
    assert.equal(freshP1.fishPoints, expectedAfterDisconnect);
  } finally {
    s1?.disconnect();
    s2?.disconnect();
    await shutdownFish();
    if (createdCode) await prisma.fishLiveTable.deleteMany({ where: { code: createdCode } });
    await new Promise((res) => io.close(() => { server.close(); res(); }));
    await cleanupUser(p1.id);
    await cleanupUser(p2.id);
    await prisma.$disconnect();
  }
});

test('slow DB transactions never stall rapid shooting or hitting', async () => {
  const user = await makeUser(10000, 300);
  const origTx = prisma.$transaction.bind(prisma);
  // Simulate slow 300ms remote DB round-trip during background flush
  prisma.$transaction = async (...args) => {
    await new Promise((r) => setTimeout(r, 300));
    return origTx(...args);
  };
  try {
    await acquireFishSession(user.id);
    const t0 = performance.now();
    // Fire 24 shots + 2 wins rapidly while background batch flush triggers
    for (let i = 0; i < 24; i++) {
      const b = sessionBet(user.id, 5);
      assert.equal(b.ok, true);
    }
    sessionWin(user.id, 40, 'Fast kill under slow DB');
    sessionWin(user.id, 15, 'Second kill under slow DB');
    const shootTotalMs = performance.now() - t0;
    assert.equal(shootTotalMs < 20, true, `Rapid burst stalled under slow DB: ${shootTotalMs}ms`);
    assert.equal(getLiveFishPoints(user.id), 235);

    await flushUserFishSession(user.id);
    const fresh = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(fresh.fishPoints, 235);
  } finally {
    prisma.$transaction = origTx;
    await cleanupUser(user.id);
    await prisma.$disconnect();
  }
});

test('jitter bursts up to 6 shots succeed while sustained rapid spam is rate-limited', async () => {
  await loadFishSettings();
  const user = await makeUser(10000, 500);
  const server = http.createServer();
  const io = new SocketServer(server, { transports: ['websocket'] });
  let s1 = null;
  try {
    await attach(io.of('/fish'));
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const { port } = server.address();
    const sock = ioc(`http://127.0.0.1:${port}/fish`, {
      auth: { token: signPlayer(user.id) },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise((res, rej) => { sock.once('init', res); sock.once('connect_error', rej); });
    s1 = sock;

    const bounds = { x0: 0, x1: 1600, y0: 0, y1: 900 };
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        new Promise((res) =>
          sock.emit('shoot', { bet: 1, shotId: `burst-${i}`, angle: -Math.PI / 2, bounds, firedAt: Date.now() }, res),
        ),
      ),
    );
    const okCount = results.filter((r) => r.ok).length;
    const tooFastCount = results.filter((r) => r.error === 'Too fast').length;
    assert.equal(okCount, 6, `Expected 6 burst shots allowed, got ${okCount}`);
    assert.equal(tooFastCount, 4, `Expected remaining 4 spam shots limited, got ${tooFastCount}`);
  } finally {
    s1?.disconnect();
    await shutdownFish();
    await new Promise((res) => io.close(() => { server.close(); res(); }));
    await cleanupUser(user.id);
    await prisma.$disconnect();
  }
});

test('socket credit RPC fuses session flush and atomic credit move in one DB transaction without losing buffered rows', async () => {
  await loadFishSettings();
  const user = await makeUser(50000, 100);
  const server = http.createServer();
  const io = new SocketServer(server, { transports: ['websocket'] });
  const origTx = prisma.$transaction.bind(prisma);
  let sock = null;
  let txCount = 0;

  try {
    await attach(io.of('/fish'));
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const { port } = server.address();
    sock = ioc(`http://127.0.0.1:${port}/fish`, {
      auth: { token: signPlayer(user.id) },
      transports: ['websocket'],
      reconnection: false,
    });
    const init = await new Promise((res, rej) => { sock.once('init', res); sock.once('connect_error', rej); });
    assert.equal(init.balance, 100);
    assert.equal(init.accountBalance, 50000);

    const joined = await new Promise((res) => sock.emit('join', { mode: 'solo' }, res));
    assert.equal(joined.ok, true);

    // Track balance push events
    const balEvents = [];
    sock.on('balance', (d) => balEvents.push(d));

    // Buffer live bet and win in RAM before credit move (DB stays at 100)
    assert.equal(sessionBet(user.id, 10).ok, true);
    sessionWin(user.id, 50, 'Buffered catch');
    assert.equal(getLiveFishPoints(user.id), 140);
    assert.equal((await prisma.user.findUnique({ where: { id: user.id } })).fishPoints, 100);

    prisma.$transaction = async (...args) => {
      txCount++;
      return origTx(...args);
    };

    // Invalid kind rejects cleanly without touching DB
    const badRes = await new Promise((res) => sock.emit('credit', { kind: 'bad', requestId: 'bad-req' }, res));
    assert.equal(Boolean(badRes.error), true);
    assert.equal(txCount, 0);

    // +100 via WebSocket 'credit' RPC fuses buffered -10/+50 + +100 in a SINGLE $transaction
    const inReqId = `ws-in-${Date.now()}`;
    const inRes = await new Promise((res) => sock.emit('credit', { kind: 'in', requestId: inReqId }, res));
    assert.equal(inRes.ok, true);
    assert.equal(inRes.moved, 100);
    assert.equal(inRes.fishPoints, 240);
    assert.equal(inRes.balance, 40000);
    assert.equal(inRes.replayed, false);
    assert.equal(txCount, 1, 'Expected session flush + creditIn fused into 1 transaction');
    assert.equal(getLiveFishPoints(user.id), 240);

    const dbAfterIn = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(dbAfterIn.fishPoints, 240);
    assert.equal(dbAfterIn.balance, 40000);
    assert.equal(balEvents.some((e) => e.balance === 240 && e.accountBalance === 40000), true);

    // Subsequent bet before replay must NOT be overwritten when same requestId replays
    assert.equal(sessionBet(user.id, 20).ok, true);
    assert.equal(getLiveFishPoints(user.id), 220);
    const replayRes = await new Promise((res) => sock.emit('credit', { kind: 'in', requestId: inReqId }, res));
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.replayed, true);
    assert.equal(getLiveFishPoints(user.id), 220);

    // Spend 30 so live=190 (< 200) while DB still=240 (>= 200); -200 must fail and restore buffered rows
    assert.equal(sessionBet(user.id, 30).ok, true);
    assert.equal(getLiveFishPoints(user.id), 190);
    const failOutRes = await new Promise((res) => sock.emit('credit', { kind: 'out', requestId: `ws-out-fail-${Date.now()}` }, res));
    assert.equal(Boolean(failOutRes.error), true);
    assert.notEqual(failOutRes.ok, true);
    assert.equal(getLiveFishPoints(user.id), 190, 'Buffered bets must remain intact after failed credit_out');

    // Add buffered win +60 -> live=250, then -200 in ONE fused transaction -> live=50, balance=60000
    sessionWin(user.id, 60, 'Big catch');
    assert.equal(getLiveFishPoints(user.id), 250);
    txCount = 0;
    const outRes = await new Promise((res) => sock.emit('credit', { kind: 'out', requestId: `ws-out-ok-${Date.now()}` }, res));
    assert.equal(outRes.ok, true);
    assert.equal(outRes.moved, 200);
    assert.equal(outRes.fishPoints, 50);
    assert.equal(outRes.balance, 60000);
    assert.equal(outRes.replayed, false);
    assert.equal(txCount, 1, 'Expected session flush + creditOut fused into 1 transaction');
    assert.equal(getLiveFishPoints(user.id), 50);

    const dbFinal = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(dbFinal.fishPoints, 50);
    assert.equal(dbFinal.balance, 60000);

    const fishTxCount = await prisma.fishTransaction.count({ where: { userId: user.id } });
    // 2 buffered before in (bet 10, win 50) + 1 credit_in + 3 buffered (bet 20, bet 30, win 60) + 1 credit_out = 7
    assert.equal(fishTxCount, 7);
  } finally {
    prisma.$transaction = origTx;
    sock?.disconnect();
    await shutdownFish();
    await new Promise((res) => io.close(() => { server.close(); res(); }));
    await cleanupUser(user.id);
    await prisma.$disconnect();
  }
});
