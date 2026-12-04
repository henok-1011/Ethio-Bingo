import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/db.js';
import { dayKey, revealStreak, recordStreakPlay } from '../src/streak.js';

async function withTempUser(run) {
  const telegramId = `streak-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const user = await prisma.user.create({
    data: { telegramId, firstName: 'Streak Test' },
  });
  try {
    await run(user);
  } finally {
    await prisma.streakReward.deleteMany({ where: { userId: user.id } });
    await prisma.transaction.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  }
}

test('the first card of the day credits exactly one wheel prize', async () => {
  await withTempUser(async (user) => {
    const first = await recordStreakPlay(user.id);
    assert.equal(first.streakCount, 1);
    assert.equal(first.dayNumber, 1);
    assert.ok(first.pending, 'a wheel result is waiting to be revealed');
    assert.ok(first.pending.prize > 0);
    assert.equal(first.pending.segments[first.pending.segmentIndex] * 100, first.pending.prize);

    const afterFirst = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(afterFirst.bonusBalance, first.pending.prize);
    assert.equal(afterFirst.lastStreakDay, dayKey());
    assert.equal(afterFirst.balance, 0);

    // A second card in the same round must not spin or pay again.
    const second = await recordStreakPlay(user.id);
    assert.equal(second.streakCount, 1);
    const afterSecond = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(afterSecond.bonusBalance, first.pending.prize);
    assert.equal(await prisma.streakReward.count({ where: { userId: user.id } }), 1);
    assert.equal(
      await prisma.transaction.count({ where: { userId: user.id, type: 'bonus' } }),
      1,
    );
  });
});

test('completing day seven promotes the tier, awards a freeze, and stays revealed once', async () => {
  await withTempUser(async (user) => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await prisma.user.update({
      where: { id: user.id },
      data: { streakCount: 6, longestStreak: 6, lastStreakDay: dayKey(yesterday) },
    });

    const summary = await recordStreakPlay(user.id);
    assert.equal(summary.streakCount, 7);
    assert.equal(summary.pending.tierUp, true);
    assert.equal(summary.pending.tierAfter, 'Silver');
    assert.equal(summary.tier.name, 'Silver');
    assert.equal(summary.freezes, 1);

    const row = await prisma.streakReward.findFirst({ where: { userId: user.id } });
    assert.equal(row.revealed, false);
    const revealed = await revealStreak(user.id, dayKey());
    assert.equal(revealed.pending, null);
    const stored = await prisma.streakReward.findUnique({ where: { id: row.id } });
    assert.equal(stored.revealed, true);
  });
});
