import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/db.js';
import { alertTargets, resolveAlertChatIds } from '../src/alerts.js';

test('alert targets accept chat IDs and @usernames, and usernames resolve case-insensitively', async () => {
  const telegramId = String(9_100_000_000 + Math.floor(Math.random() * 1_000_000));
  const username = `Alert_Tester_${telegramId.slice(-5)}`;
  const user = await prisma.user.create({ data: { telegramId, username } });
  const before = process.env.ALERT_CHAT_IDS;
  try {
    process.env.ALERT_CHAT_IDS = `615283175, @${username.toLowerCase()}, @nobody_here_123, not valid!`;
    const targets = alertTargets();
    assert.deepEqual(targets.ids, ['615283175']);
    assert.deepEqual(targets.usernames, [username.toLowerCase(), 'nobody_here_123']);

    const ids = await resolveAlertChatIds();
    assert.deepEqual(ids.sort(), ['615283175', telegramId].sort());
  } finally {
    if (before === undefined) delete process.env.ALERT_CHAT_IDS;
    else process.env.ALERT_CHAT_IDS = before;
    await prisma.user.delete({ where: { id: user.id } });
  }
});
