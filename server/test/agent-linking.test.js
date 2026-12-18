import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123:TEST';
process.env.TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || 'etioricabingo_bot';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'https://bingo.test';

const { prisma } = await import('../src/db.js');
const { handleUpdate } = await import('../src/telegram.js');
const { AGENT_DENIED_TEXT, AGENT_LINK_PROMPT_TEXT, clearAgentDraft, handleAgentBotMessage } = await import(
  '../src/agent-bot.js'
);
const { isTelegramUserId, linkAgentByVerifiedPhone, normalizePhone } = await import(
  '../src/agent-linking.js'
);

const stamp = Date.now();
let seq = 0;
const createdTelegramIds = new Set();

function nextTelegramId() {
  seq += 1;
  // Positive numeric ID, in the safe integer range, unique per test run.
  const id = `88${String(stamp).slice(-9)}${String(seq).padStart(2, '0')}`;
  createdTelegramIds.add(id);
  return id;
}

function nextSyntheticId() {
  seq += 1;
  return `agent-link-test-${stamp}-${seq}`;
}

function nextReferralCode() {
  return `L${stamp.toString(36).toUpperCase()}${seq}`;
}

function dm(telegramId, text) {
  return {
    from: { id: Number(telegramId), first_name: 'Link Test', username: 'linktest' },
    chat: { id: Number(telegramId), type: 'private' },
    text,
  };
}

async function withMockFetch(fn) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
  };
  try {
    const result = await fn(calls);
    return { result, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function makeSyntheticAgent({ phone, balance = 0, isActive = true, isBanned = false }) {
  const user = await prisma.user.create({
    data: {
      telegramId: nextSyntheticId(),
      firstName: 'Synthetic Agent',
      phone,
      role: 'agent',
      balance,
      isBanned,
    },
  });
  const agent = await prisma.agent.create({
    data: {
      userId: user.id,
      referralCode: nextReferralCode(),
      commissionBalance: 12345,
      totalEarned: 50000,
      isActive,
    },
  });
  return { user, agent };
}

async function makeNumericUser({ phone = null, balance = 0, bonusBalance = 0, derash = 0, role = 'player' } = {}) {
  const telegramId = nextTelegramId();
  const user = await prisma.user.create({
    data: {
      telegramId,
      firstName: 'Player',
      username: 'player',
      phone,
      role,
      balance,
      bonusBalance,
      derash,
    },
  });
  return { user, telegramId };
}

async function cleanup({ agents = [], users = [] }) {
  for (const ctx of agents) {
    clearAgentDraft(ctx.agent.id);
    await prisma.agentWithdrawal.deleteMany({ where: { agentId: ctx.agent.id } }).catch(() => {});
    await prisma.agentTransaction.deleteMany({ where: { agentId: ctx.agent.id } }).catch(() => {});
    await prisma.referral.deleteMany({ where: { agentId: ctx.agent.id } }).catch(() => {});
  }
  const numericUsers = createdTelegramIds.size
    ? await prisma.user
        .findMany({ where: { telegramId: { in: [...createdTelegramIds] } }, select: { id: true } })
        .catch(() => [])
    : [];
  const userIds = [
    ...new Set([
      ...users.map((user) => user.id),
      ...agents.map((ctx) => ctx.user.id),
      ...agents.map((ctx) => ctx.agent.userId).filter(Boolean),
      ...numericUsers.map((user) => user.id),
    ]),
  ];
  await prisma.agentTransaction.deleteMany({ where: { referenceUserId: { in: userIds } } }).catch(() => {});
  await prisma.transaction.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.deposit.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.withdrawal.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.gamePlayer.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.referral.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.streakReward.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  for (const ctx of agents) {
    await prisma.agent.delete({ where: { id: ctx.agent.id } }).catch(() => {});
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
}

test('normalizes Ethiopian phone numbers from Telegram contacts and agent profiles', () => {
  assert.equal(normalizePhone('+251 911 223 344'), '0911223344');
  assert.equal(normalizePhone('251911223344'), '0911223344');
  assert.equal(normalizePhone('0911223344'), '0911223344');
  assert.equal(normalizePhone('911223344'), '0911223344');
  assert.equal(normalizePhone('0711223344'), '0711223344');
  assert.equal(normalizePhone('12345'), '');
  assert.equal(normalizePhone(null), '');
  assert.equal(isTelegramUserId('123456'), true);
  assert.equal(isTelegramUserId('agent-123'), false);
});

test('a phone contact share links a new Telegram account to the unlinked agent and opens the menu', async () => {
  const ctx = await makeSyntheticAgent({ phone: '0911223344', balance: 5000 });
  const telegramId = nextTelegramId();
  try {
    await withMockFetch(async () => {
      await handleUpdate({
        message: {
          from: { id: Number(telegramId), first_name: 'New Agent', username: 'newagent' },
          chat: { id: Number(telegramId), type: 'private' },
          contact: { phone_number: '+251911223344', user_id: Number(telegramId), first_name: 'New Agent' },
        },
      });
    });

    const linkedUser = await prisma.user.findUnique({
      where: { telegramId },
      include: { agent: true },
    });
    assert.ok(linkedUser);
    assert.equal(linkedUser.role, 'agent');
    assert.equal(linkedUser.balance, 5000);
    assert.equal(linkedUser.agent.id, ctx.agent.id);
    assert.equal(linkedUser.agent.commissionBalance, 12345);
    assert.equal(linkedUser.agent.totalEarned, 50000);

    const synthetic = await prisma.user.findUnique({ where: { id: ctx.user.id }, include: { agent: true } });
    assert.equal(synthetic.role, 'player');
    assert.equal(synthetic.balance, 0);
    assert.equal(synthetic.agent, null);

    const menu = await handleAgentBotMessage(dm(telegramId, '/agent'));
    assert.equal(menu.handled, true);
    assert.match(menu.replies[0].text, /የኤጀንት ምናሌ/);
    assert.match(menu.replies[0].text, /123\.45 ብር/);
    assert.equal(menu.replies[0].reply_markup.is_persistent, true);
  } finally {
    await cleanup({ agents: [ctx] });
  }
});

test('linking an existing player account merges wallet items and keeps the agent record', async () => {
  const ctx = await makeSyntheticAgent({ phone: '0922334455', balance: 5000 });
  const player = await makeNumericUser({ phone: '251922334455', balance: 1000, bonusBalance: 200, derash: 300 });
  try {
    await prisma.transaction.create({
      data: { userId: ctx.user.id, type: 'adjustment', amount: 5000, status: 'completed' },
    });

    await withMockFetch(async (calls) => {
      await handleUpdate({
        message: {
          from: { id: Number(player.telegramId), first_name: 'Player', username: 'player' },
          chat: { id: Number(player.telegramId), type: 'private' },
          contact: { phone_number: '+251922334455', user_id: Number(player.telegramId) },
        },
      });
      const hasMenu = calls.some((call) => /የኤጀንት ምናሌ/.test(call.body?.text || ''));
      assert.equal(hasMenu, true);
    });

    const linkedUser = await prisma.user.findUnique({
      where: { id: player.user.id },
      include: { agent: true },
    });
    assert.equal(linkedUser.role, 'agent');
    assert.equal(linkedUser.balance, 6000);
    assert.equal(linkedUser.bonusBalance, 200);
    assert.equal(linkedUser.derash, 300);
    assert.equal(linkedUser.agent.id, ctx.agent.id);
    assert.equal(linkedUser.agent.commissionBalance, 12345);

    const synthetic = await prisma.user.findUnique({ where: { id: ctx.user.id } });
    assert.equal(synthetic.role, 'player');
    assert.equal(synthetic.balance, 0);
    assert.equal(synthetic.bonusBalance, 0);
    assert.equal(synthetic.derash, 0);
    assert.match(synthetic.telegramId, /^agent-link-test-/);

    const moved = await prisma.transaction.findFirst({ where: { userId: player.user.id } });
    assert.ok(moved);
    assert.equal(moved.amount, 5000);

    const menu = await handleAgentBotMessage(dm(player.telegramId, '/agent'));
    assert.match(menu.replies[0].text, /የኤጀንት ምናሌ/);
  } finally {
    await cleanup({ agents: [ctx], users: [player.user] });
  }
});

test('a contact share that does not belong to the sender does not link an agent', async () => {
  const ctx = await makeSyntheticAgent({ phone: '0933445566' });
  const stranger = await makeNumericUser();
  try {
    const { calls } = await withMockFetch(async () => {
      await handleUpdate({
        message: {
          from: { id: Number(stranger.telegramId), first_name: 'Stranger', username: 'stranger' },
          chat: { id: Number(stranger.telegramId), type: 'private' },
          contact: {
            phone_number: '+251933445566',
            user_id: Number(stranger.telegramId) + 1,
          },
        },
      });
    });

    const freshAgentUser = await prisma.user.findUnique({ where: { id: ctx.user.id }, include: { agent: true } });
    assert.match(freshAgentUser.telegramId, /^agent-link-test-/);
    assert.equal(freshAgentUser.agent.id, ctx.agent.id);

    const freshStranger = await prisma.user.findUnique({ where: { id: stranger.user.id }, include: { agent: true } });
    assert.equal(freshStranger.agent, null);
    assert.equal(freshStranger.role, 'player');
    assert.equal(calls.some((call) => /የኤጀንት ምናሌ/.test(call.body?.text || '')), false);
  } finally {
    await cleanup({ agents: [ctx], users: [stranger.user] });
  }
});

test('two active agents with the same phone number are not linked automatically', async () => {
  const first = await makeSyntheticAgent({ phone: '0944556677' });
  const second = await makeSyntheticAgent({ phone: '251944556677' });
  const caller = nextTelegramId();
  try {
    const result = await linkAgentByVerifiedPhone({ telegramId: caller, phone: '+251944556677' });
    assert.equal(result.linked, false);
    assert.equal(result.reason, 'ambiguous_phone');

    const stillFirst = await prisma.user.findUnique({ where: { id: first.user.id } });
    const stillSecond = await prisma.user.findUnique({ where: { id: second.user.id } });
    assert.match(stillFirst.telegramId, /^agent-link-test-/);
    assert.match(stillSecond.telegramId, /^agent-link-test-/);
  } finally {
    await cleanup({ agents: [first, second] });
  }
});

test('/agent asks an unlinked Telegram account to share a phone, then denies a wrong number', async () => {
  const stranger = await makeNumericUser({ phone: '0955667788' });
  let pendingId = null;
  try {
    const prompt = await handleAgentBotMessage(dm(stranger.telegramId, '/agent'));
    assert.equal(prompt.handled, true);
    assert.equal(prompt.replies[0].text, AGENT_LINK_PROMPT_TEXT);
    assert.equal(prompt.replies[0].reply_markup.keyboard[0][0].request_contact, true);
    pendingId = stranger.telegramId;

    const { calls } = await withMockFetch(async () => {
      await handleUpdate({
        message: {
          from: { id: Number(stranger.telegramId), first_name: 'Stranger', username: 'stranger' },
          chat: { id: Number(stranger.telegramId), type: 'private' },
          contact: { phone_number: '+251955667788', user_id: Number(stranger.telegramId) },
        },
      });
    });

    const fresh = await prisma.user.findUnique({ where: { id: stranger.user.id }, include: { agent: true } });
    assert.equal(fresh.role, 'player');
    assert.equal(fresh.agent, null);
    assert.equal(calls.some((call) => call.body?.text === AGENT_DENIED_TEXT), true);
    assert.equal(calls.some((call) => /የኤጀንት ምናሌ/.test(call.body?.text || '')), false);
  } finally {
    if (pendingId) clearAgentDraft(pendingId);
    await cleanup({ users: [stranger.user] });
  }
});
