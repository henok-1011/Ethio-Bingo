import { Router } from 'express';
import { prisma } from '../db.js';
import { requirePlayer } from '../auth.js';
import { asyncHandler, AppError } from '../util.js';
import {
  FISH_CREDIT_IN_POINTS,
  FISH_CREDIT_OUT_POINTS,
  creditFishIn,
  creditFishOut,
  fishDisplayName,
  flushUserFishSession,
} from './wallet.js';
import { pushBalance } from './rooms.js';
import { emitToUser } from '../realtime.js';

const router = Router();
router.use(requirePlayer);

router.get(
  '/state',
  asyncHandler(async (req, res) => {
    if (req.user.isBanned) throw new AppError('This account is banned.', 403);
    await flushUserFishSession(req.user.id);
    const fresh = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { fishPoints: true, balance: true, bonusBalance: true },
    });
    res.json({
      id: req.user.id,
      name: fishDisplayName(req.user),
      fishPoints: fresh ? fresh.fishPoints : req.user.fishPoints,
      balance: fresh ? fresh.balance : req.user.balance,
      bonusBalance: fresh ? fresh.bonusBalance : req.user.bonusBalance,
      role: req.user.role,
      credit: { addPoints: FISH_CREDIT_IN_POINTS, outPoints: FISH_CREDIT_OUT_POINTS },
    });
  }),
);

function requestIdOf(req) {
  const raw = req.get('Idempotency-Key') || req.body?.requestId || '';
  const value = String(raw || '').trim();
  return value || null;
}

router.post(
  '/credit-in',
  asyncHandler(async (req, res) => {
    const result = await creditFishIn(req.user.id, FISH_CREDIT_IN_POINTS, requestIdOf(req));
    pushBalance(req.user.id, result.fishPoints, result.balance);
    emitToUser(req.user.id, 'balance', { balance: result.balance });
    res.json({
      ok: true,
      moved: FISH_CREDIT_IN_POINTS,
      fishPoints: result.fishPoints,
      balance: result.balance,
      replayed: Boolean(result.replayed),
    });
  }),
);

router.post(
  '/credit-out',
  asyncHandler(async (req, res) => {
    const result = await creditFishOut(req.user.id, FISH_CREDIT_OUT_POINTS, requestIdOf(req));
    pushBalance(req.user.id, result.fishPoints, result.balance);
    emitToUser(req.user.id, 'balance', { balance: result.balance });
    res.json({
      ok: true,
      moved: FISH_CREDIT_OUT_POINTS,
      fishPoints: result.fishPoints,
      balance: result.balance,
      replayed: Boolean(result.replayed),
    });
  }),
);

router.get(
  '/history',
  asyncHandler(async (req, res) => {
    await flushUserFishSession(req.user.id);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const where = {
      userId: req.user.id,
      ...(req.query.skip === 'bet' ? { type: { not: 'bet' } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.fishTransaction.findMany({
        where,
        orderBy: { id: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.fishTransaction.count({ where }),
    ]);
    res.json({
      history: rows.map((t) => ({
        id: t.id,
        type: t.type,
        amount: t.amount,
        balance_after: t.balanceAfter,
        note: t.note,
        created_at: t.createdAt,
      })),
      total,
    });
  }),
);

export default router;
