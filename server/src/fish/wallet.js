import { prisma } from '../db.js';
import { AppError } from '../util.js';
import { emitToUser } from '../realtime.js';

// Fish credit is stored in User.fishPoints. 1 fish point = 1 ETB.
// Account money is stored in User.balance in santim (1 ETB = 100 santim).
export const FISH_CREDIT_IN_POINTS = 100;
export const FISH_CREDIT_OUT_POINTS = 200;
export const FISH_POINT_SANTIM = 100;

function pushAccountBalance(userId, balance) {
  emitToUser(userId, 'balance', { balance });
}

export function fishDisplayName(user) {
  return `${user.firstName || user.username || 'Player'} #${user.id}`;
}

// Move 100 ETB from the player's account balance into Fish credit.
export async function creditFishIn(userId, points = FISH_CREDIT_IN_POINTS) {
  const move = Number(points);
  if (move !== FISH_CREDIT_IN_POINTS) throw new AppError('Fish credit is added in steps of 100 points.');
  const santim = move * FISH_POINT_SANTIM;

  const fresh = await prisma.$transaction(async (tx) => {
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

  pushAccountBalance(userId, fresh.balance);
  return fresh;
}

// Move 200 ETB from Fish credit back to the player's account balance.
export async function creditFishOut(userId, points = FISH_CREDIT_OUT_POINTS) {
  const move = Number(points);
  if (move !== FISH_CREDIT_OUT_POINTS) throw new AppError('Fish credit is taken out in steps of 200 points.');
  const santim = move * FISH_POINT_SANTIM;

  const fresh = await prisma.$transaction(async (tx) => {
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

  pushAccountBalance(userId, fresh.balance);
  return fresh;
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
