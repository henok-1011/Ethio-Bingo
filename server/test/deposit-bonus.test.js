import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/db.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import {
  creditDepositBonus,
  depositBonusPercent,
  depositBonusSantim,
  depositBonusText,
} from '../src/deposit-bonus.js';

test('deposit bonus is on by default at 20 percent', () => {
  assert.equal(DEFAULT_SETTINGS.depositBonusEnabled, '1');
  assert.equal(DEFAULT_SETTINGS.depositBonusPercent, '20');
  assert.equal(depositBonusPercent({ depositBonusEnabled: '1', depositBonusPercent: '20' }), 20);
  assert.equal(
    depositBonusSantim(10000, { depositBonusEnabled: '1', depositBonusPercent: '20' }),
    2000,
  );
});

test('the admin toggle and percentage control the deposit bonus', () => {
  assert.equal(
    depositBonusSantim(10000, { depositBonusEnabled: '0', depositBonusPercent: '20' }),
    0,
  );
  assert.equal(
    depositBonusSantim(10000, { depositBonusEnabled: '1', depositBonusPercent: '0' }),
    0,
  );
  assert.equal(
    depositBonusSantim(10000, { depositBonusEnabled: '1', depositBonusPercent: '12.5' }),
    1250,
  );
});

test('deposit bonus rounds to the nearest santim and is capped at 100 percent', () => {
  assert.equal(
    depositBonusSantim(333, { depositBonusEnabled: '1', depositBonusPercent: '20' }),
    67,
  );
  assert.equal(
    depositBonusPercent({ depositBonusEnabled: '1', depositBonusPercent: '250' }),
    100,
  );
  assert.equal(
    depositBonusSantim(0, { depositBonusEnabled: '1', depositBonusPercent: '20' }),
    0,
  );
});

test('the Telegram message states the deposit, the bonus and the play-only rule', () => {
  const text = depositBonusText('Hanna', 2000, 10000, 20);
  assert.match(text, /ሰላም Hanna!/);
  assert.match(text, /100 ብር/);
  assert.match(text, /20 ብር/);
  assert.match(text, /20%/);
  assert.match(text, /cannot be withdrawn/);
  assert.match(text, /good game/i);
});

test('the Telegram message keeps a player name on one line', () => {
  const text = depositBonusText('Hanna\nAdmin', 2000, 10000, 20);
  assert.match(text, /ሰላም Hanna Admin!/);
  assert.doesNotMatch(text, /\nAdmin/);
});

test('a deposit bonus is credited as play-only money and recorded in the ledger', async () => {
  const user = await prisma.user.create({
    data: { telegramId: `deposit-bonus-test-${Date.now()}`, firstName: 'Bonus' },
  });

  try {
    const result = await creditDepositBonus({
      userId: user.id,
      depositAmountSantim: 10000,
      depositId: 4242,
      txRef: 'BONUSTEST1',
    });
    assert.deepEqual(result, { bonus: 2000, percent: 20 });

    const fresh = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(fresh.balance, 0);
    assert.equal(fresh.bonusBalance, 2000);

    const row = await prisma.transaction.findFirst({
      where: { userId: user.id, type: 'bonus' },
    });
    assert.equal(row.amount, 2000);
    assert.equal(row.status, 'completed');
    assert.equal(row.reference, 'deposit_bonus:BONUSTEST1');
    assert.match(row.meta, /play-only/);
    assert.match(row.meta, /deposit:4242/);
  } finally {
    await prisma.transaction.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });
  }
});
