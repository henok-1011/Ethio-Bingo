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

  const outcome = await runIdempotentCredit(userId, requestId, 'credit_in', async (tx) => {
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

  if (outcome.fresh) pushAccountBalance(userId, outcome.fresh.balance);
  const result = outcome.fresh || outcome.cached;
  return { balance: result.balance, fishPoints: result.fishPoints, replayed: !outcome.fresh };
}

// Move 200 ETB from Fish credit back to the player's account balance.
export async function creditFishOut(userId, points = FISH_CREDIT_OUT_POINTS, requestId = null) {
  const move = Number(points);
  if (move !== FISH_CREDIT_OUT_POINTS) throw new AppError('Fish credit is taken out in steps of 200 points.');
  const santim = move * FISH_POINT_SANTIM;

  const outcome = await runIdempotentCredit(userId, requestId, 'credit_out', async (tx) => {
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

  if (outcome.fresh) pushAccountBalance(userId, outcome.fresh.balance);
  const result = outcome.fresh || outcome.cached;
  return { balance: result.balance, fishPoints: result.fishPoints, replayed: !outcome.fresh };
}

// Atomic debit for one shot. Returns the new fish credit, or null when the
// player does not have enough credit.
export async function fishBet(userId, points) {
  const bet = Number(points);
  if (!Number.isFinite(bet) || bet <= 0) return null;
  return prisma.$transaction(async (tx) => {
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
  });
}

// Atomic credit for a catch or a refund.
export async function fishWin(userId, points, note = null) {
  return fishAdd(userId, points, 'win', note);
}

export async function fishRefund(userId, points, note = null) {
  return fishAdd(userId, points, 'refund', note);
}

async function fishAdd(userId, points, type, note) {
  const amount = Number(points);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return prisma.$transaction(async (tx) => {
    const after = await tx.user.update({
      where: { id: userId },
      data: { fishPoints: { increment: amount } },
      select: { fishPoints: true },
    });
    await tx.fishTransaction.create({
      data: { userId, type, amount, balanceAfter: after.fishPoints, note: note || null },
    });
    return after.fishPoints;
  });
}

// Drop old idempotency rows in the background. Double taps only need a short
// window, so one day is plenty.
const cleanupTimer = setInterval(() => {
  const cutoff = new Date(Date.now() - CREDIT_REQUEST_TTL_MS);
  prisma.fishCreditRequest.deleteMany({ where: { createdAt: { lt: cutoff } } }).catch(() => {});
}, 6 * 60 * 60 * 1000);
cleanupTimer.unref?.();
