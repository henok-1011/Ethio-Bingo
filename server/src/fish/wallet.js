import { prisma } from '../db.js';
import { AppError } from '../util.js';
import { emitToUser } from '../realtime.js';

// Fish credit is stored in User.fishPoints. 1 fish point = 1 ETB.
// Account money is stored in User.balance in santim (1 ETB = 100 santim).
export const FISH_CREDIT_IN_POINTS = 100;
export const FISH_CREDIT_OUT_POINTS = 200;
export const FISH_POINT_SANTIM = 100;

const CREDIT_REQUEST_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const CREDIT_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 450;
const FLUSH_MAX_BATCH = 24;

// Active per-user Fish session ledgers. Shots, kills, and disconnect refunds
// update `available` synchronously in RAM and flush net balance deltas plus
// `FishTransaction` rows to PostgreSQL/SQLite in small batches in the
// background, eliminating 5-round-trip row-lock stalls per bullet.
const sessions = new Map();
const userLocks = new Map();

function withUserWalletLock(userId, fn) {
  const prev = userLocks.get(userId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  userLocks.set(userId, tail);
  tail.finally(() => {
    if (userLocks.get(userId) === tail) userLocks.delete(userId);
  });
  return run;
}

function makeSession(userId, available) {
  return {
    userId,
    available: Math.max(0, Number(available || 0)),
    queuedDelta: 0,
    queuedTx: [],
    refCount: 0,
    creditOutHold: 0,
    flushTimer: null,
  };
}

function clearFlushTimer(s) {
  if (s.flushTimer) {
    clearTimeout(s.flushTimer);
    s.flushTimer = null;
  }
}

function scheduleFlush(s, delayMs = FLUSH_INTERVAL_MS) {
  if (s.flushTimer) return;
  s.flushTimer = setTimeout(() => {
    s.flushTimer = null;
    withUserWalletLock(s.userId, () => flushSessionLocked(s.userId)).catch((err) => {
      console.error('[fish/wallet] background flush failed:', err.message);
    });
  }, delayMs);
  s.flushTimer.unref?.();
}

async function flushSessionLocked(userId) {
  const s = sessions.get(userId);
  if (!s) return;
  clearFlushTimer(s);
  if (s.queuedDelta === 0 && s.queuedTx.length === 0) {
    if (s.refCount <= 0) sessions.delete(userId);
    return;
  }
  const delta = s.queuedDelta;
  const txs = s.queuedTx;
  s.queuedDelta = 0;
  s.queuedTx = [];
  try {
    await prisma.$transaction(async (tx) => {
      if (delta !== 0) {
        await tx.user.update({
          where: { id: userId },
          data: { fishPoints: { increment: delta } },
        });
      }
      if (txs.length) {
        await tx.fishTransaction.createMany({ data: txs });
      }
    });
    if (s.refCount <= 0 && s.queuedDelta === 0 && s.queuedTx.length === 0) {
      sessions.delete(userId);
    }
  } catch (err) {
    s.queuedDelta += delta;
    s.queuedTx = txs.concat(s.queuedTx);
    scheduleFlush(s, 1000);
    throw err;
  }
}

export function getLiveFishPoints(userId, fallback = 0) {
  const s = sessions.get(userId);
  return s ? s.available : Number(fallback || 0);
}

export async function acquireFishSession(userId) {
  return withUserWalletLock(userId, async () => {
    let s = sessions.get(userId);
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { fishPoints: true, balance: true },
    });
    const balance = Number(row?.balance || 0);
    if (!s) {
      s = makeSession(userId, Number(row?.fishPoints || 0));
      sessions.set(userId, s);
    }
    s.refCount += 1;
    return { fishPoints: s.available, balance };
  });
}

export async function releaseFishSession(userId) {
  return withUserWalletLock(userId, async () => {
    const s = sessions.get(userId);
    if (!s) return;
    s.refCount = Math.max(0, s.refCount - 1);
    await flushSessionLocked(userId);
  });
}

export async function flushUserFishSession(userId) {
  return withUserWalletLock(userId, () => flushSessionLocked(userId));
}

export async function flushAllFishSessions() {
  const ids = [...sessions.keys()];
  await Promise.allSettled(ids.map((id) => withUserWalletLock(id, () => flushSessionLocked(id))));
}

function recordSessionDelta(s, type, delta, note = null) {
  s.available += delta;
  s.queuedDelta += delta;
  s.queuedTx.push({
    userId: s.userId,
    type,
    amount: delta,
    balanceAfter: s.available,
    note: note || null,
  });
  if (s.queuedTx.length >= FLUSH_MAX_BATCH) {
    scheduleFlush(s, 0);
  } else {
    scheduleFlush(s, FLUSH_INTERVAL_MS);
  }
  return s.available;
}

// Synchronous zero-wait debit for a shot fired from an active Fish session.
// Returns { ok, balance } or { ok: false, reason }.
export function sessionBet(userId, points) {
  const bet = Number(points);
  if (!Number.isFinite(bet) || bet <= 0) return { ok: false, reason: 'Bad shot' };
  const s = sessions.get(userId);
  if (!s) return { ok: false, reason: 'No session' };
  if (s.creditOutHold > 0) return { ok: false, reason: 'Credit update in progress' };
  if (s.available < bet) return { ok: false, reason: 'Not enough points' };
  return { ok: true, balance: recordSessionDelta(s, 'bet', -bet, 'Shot') };
}

// Synchronous zero-wait credit for a catch on an active Fish session.
export function sessionWin(userId, points, note = null) {
  const amount = Number(points);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const s = sessions.get(userId);
  if (!s) return null;
  return recordSessionDelta(s, 'win', amount, note);
}

// Synchronous refund for shots in flight when a socket disconnects or server shuts down.
export function sessionRefund(userId, points, note = null) {
  const amount = Number(points);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const s = sessions.get(userId);
  if (!s) return null;
  return recordSessionDelta(s, 'refund', amount, note || 'Shots in flight at disconnect');
}

function pushAccountBalance(userId, balance) {
  emitToUser(userId, 'balance', { balance });
}

export function fishDisplayName(user) {
  return `${user.firstName || user.username || 'Player'} #${user.id}`;
}

function cleanRequestId(value) {
  if (value === undefined || value === null || value === '') return null;
  const key = String(value).trim();
  if (!CREDIT_REQUEST_RE.test(key)) throw new AppError('Invalid credit request id.');
  return key;
}

// Run a credit move inside one transaction. When the client sends the same
// request id twice (double tap, retry, flaky network), the first move wins and
// the second call returns the stored result without moving money again.
async function runIdempotentCredit(userId, requestId, kind, moveTx) {
  const key = cleanRequestId(requestId);
  if (!key) {
    const fresh = await prisma.$transaction(moveTx);
    return { fresh, cached: null };
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.fishCreditRequest.findUnique({
        where: { userId_requestId: { userId, requestId: key } },
      });
      if (existing) {
        return { fresh: null, cached: JSON.parse(existing.response) };
      }
      const fresh = await moveTx(tx);
      const cached = { fishPoints: fresh.fishPoints, balance: fresh.balance };
      await tx.fishCreditRequest.create({
        data: { userId, requestId: key, kind, response: JSON.stringify(cached) },
      });
      return { fresh, cached };
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const existing = await prisma.fishCreditRequest.findUnique({
        where: { userId_requestId: { userId, requestId: key } },
      });
      if (existing) return { fresh: null, cached: JSON.parse(existing.response) };
    }
    throw err;
  }
}

// Move 100 ETB from the player's account balance into Fish credit.
export async function creditFishIn(userId, points = FISH_CREDIT_IN_POINTS, requestId = null) {
  const move = Number(points);
  if (move !== FISH_CREDIT_IN_POINTS) throw new AppError('Fish credit is added in steps of 100 points.');
  const santim = move * FISH_POINT_SANTIM;

  const outcome = await withUserWalletLock(userId, async () => {
    await flushSessionLocked(userId);
    const res = await runIdempotentCredit(userId, requestId, 'credit_in', async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) throw new AppError('User not found.', 404);
      if (user.isBanned) throw new AppError('This account is banned.', 403);

      const updated = await tx.user.updateMany({
        where: { id: userId, balance: { gte: santim } },
        data: {
          balance: { decrement: santim },
          fishPoints: { increment: move },
        },
      });
      if (updated.count === 0) {
        throw new AppError(`Not enough account balance. You need ${move} ETB in your account.`);
      }
      const after = await tx.user.findUnique({
        where: { id: userId },
        select: { balance: true, fishPoints: true },
      });
      await tx.fishTransaction.create({
        data: {
          userId,
          type: 'credit_in',
          amount: move,
          balanceAfter: after.fishPoints,
          note: `${move} ETB moved from account to Fish`,
        },
      });
      await tx.transaction.create({
        data: {
          userId,
          type: 'fish_credit',
          amount: santim,
          status: 'completed',
          reference: 'fish',
          meta: `${move} fish points added (1 point = 1 ETB)`,
        },
      });
      return after;
    });
    const s = sessions.get(userId);
    if (s && res.fresh) s.available = res.fresh.fishPoints + s.queuedDelta;
    return res;
  });

  if (outcome.fresh) pushAccountBalance(userId, outcome.fresh.balance);
  const result = outcome.fresh || outcome.cached;
  return {
    balance: result.balance,
    fishPoints: getLiveFishPoints(userId, result.fishPoints),
    replayed: !outcome.fresh,
  };
}

// Move 200 ETB from Fish credit back to the player's account balance.
export async function creditFishOut(userId, points = FISH_CREDIT_OUT_POINTS, requestId = null) {
  const move = Number(points);
  if (move !== FISH_CREDIT_OUT_POINTS) throw new AppError('Fish credit is taken out in steps of 200 points.');
  const santim = move * FISH_POINT_SANTIM;

  const outcome = await withUserWalletLock(userId, async () => {
    const s = sessions.get(userId);
    if (s) s.creditOutHold += 1;
    try {
      await flushSessionLocked(userId);
      const res = await runIdempotentCredit(userId, requestId, 'credit_out', async (tx) => {
        const user = await tx.user.findUnique({ where: { id: userId } });
        if (!user) throw new AppError('User not found.', 404);
        if (user.isBanned) throw new AppError('This account is banned.', 403);

        const updated = await tx.user.updateMany({
          where: { id: userId, fishPoints: { gte: move } },
          data: {
            fishPoints: { decrement: move },
            balance: { increment: santim },
          },
        });
        if (updated.count === 0) {
          throw new AppError(`You need at least ${move} fish credit to move points back to your account.`);
        }
        const after = await tx.user.findUnique({
          where: { id: userId },
          select: { balance: true, fishPoints: true },
        });
        await tx.fishTransaction.create({
          data: {
            userId,
            type: 'credit_out',
            amount: -move,
            balanceAfter: after.fishPoints,
            note: `${move} ETB moved from Fish to account`,
          },
        });
        await tx.transaction.create({
          data: {
            userId,
            type: 'fish_credit_return',
            amount: santim,
            status: 'completed',
            reference: 'fish',
            meta: `${move} fish points moved back to account (1 point = 1 ETB)`,
          },
        });
        return after;
      });
      if (s && res.fresh) s.available = res.fresh.fishPoints + s.queuedDelta;
      return res;
    } finally {
      if (s) s.creditOutHold = Math.max(0, s.creditOutHold - 1);
    }
  });

  if (outcome.fresh) pushAccountBalance(userId, outcome.fresh.balance);
  const result = outcome.fresh || outcome.cached;
  return {
    balance: result.balance,
    fishPoints: getLiveFishPoints(userId, result.fishPoints),
    replayed: !outcome.fresh,
  };
}

// Direct DB helpers kept for standalone callers outside an active socket session.
export async function fishBet(userId, points) {
  if (sessions.has(userId)) {
    const res = sessionBet(userId, points);
    return res.ok ? res.balance : null;
  }
  const bet = Number(points);
  if (!Number.isFinite(bet) || bet <= 0) return null;
  return withUserWalletLock(userId, () => prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: { id: userId, fishPoints: { gte: bet } },
      data: { fishPoints: { decrement: bet } },
    });
    if (updated.count === 0) return null;
    const after = await tx.user.findUnique({ where: { id: userId }, select: { fishPoints: true } });
    await tx.fishTransaction.create({
      data: { userId, type: 'bet', amount: -bet, balanceAfter: after.fishPoints, note: 'Shot' },
    });
    return after.fishPoints;
  }));
}

export async function fishWin(userId, points, note = null) {
  if (sessions.has(userId)) return sessionWin(userId, points, note);
  return fishAdd(userId, points, 'win', note);
}

export async function fishRefund(userId, points, note = null) {
  if (sessions.has(userId)) return sessionRefund(userId, points, note);
  return fishAdd(userId, points, 'refund', note);
}

async function fishAdd(userId, points, type, note) {
  const amount = Number(points);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return withUserWalletLock(userId, () => prisma.$transaction(async (tx) => {
    const after = await tx.user.update({
      where: { id: userId },
      data: { fishPoints: { increment: amount } },
      select: { fishPoints: true },
    });
    await tx.fishTransaction.create({
      data: { userId, type, amount, balanceAfter: after.fishPoints, note: note || null },
    });
    return after.fishPoints;
  }));
}

// Drop old idempotency rows in the background. Double taps only need a short
// window, so one day is plenty.
const cleanupTimer = setInterval(() => {
  const cutoff = new Date(Date.now() - CREDIT_REQUEST_TTL_MS);
  prisma.fishCreditRequest.deleteMany({ where: { createdAt: { lt: cutoff } } }).catch(() => {});
}, 6 * 60 * 60 * 1000);
cleanupTimer.unref?.();
