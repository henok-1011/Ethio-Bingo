import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || 'etioricabingo_bot';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'https://bingo.test';

const { prisma } = await import('../src/db.js');
const {
  AGENT_DENIED_TEXT,
  AGENT_LINK_PROMPT_TEXT,
  AGENT_MENU,
  agentMenuKeyboard,
  clearAgentDraft,
  handleAgentBotMessage,
} = await import('../src/agent-bot.js');

const stamp = Date.now();
let seq = 0;

function nextTelegramId() {
  seq += 1;
  // Non-numeric IDs keep these test users out of the concurrent broadcast test.
  return `agent-bot-test-${stamp}-${seq}`;
}

function nextReferralCode() {
  return `T${stamp.toString(36).toUpperCase()}${seq}`;
}

function dm(telegramId, text) {
  return {
    from: { id: telegramId, first_name: 'Agent Test', username: 'agenttest' },
    chat: { id: telegramId, type: 'private' },
    text,
  };
}

async function send(telegramId, text) {
  return handleAgentBotMessage(dm(telegramId, text));
}

async function makeUser({ role = 'player', isBanned = false } = {}) {
  const telegramId = nextTelegramId();
  return prisma.user.create({
    data: {
      telegramId,
      firstName: 'Agent Test',
      username: 'agenttest',
      phone: '0911223344',
      role,
      isBanned,
    },
  });
}

async function makeAgent({ balance = 0, totalEarned = 0, activeReferrals = 0, isActive = true, isBanned = false } = {}) {
  const user = await makeUser({ role: 'agent', isBanned });
  const agent = await prisma.agent.create({
    data: {
      userId: user.id,
      referralCode: nextReferralCode(),
      commissionBalance: balance,
      totalEarned,
      activeReferralCount: activeReferrals,
      isActive,
    },
  });
  return { user, agent, telegramId: user.telegramId };
}

async function cleanup({ users = [], agents = [], referredUsers = [], games = [] }) {
  for (const agent of agents) {
    clearAgentDraft(agent.telegramId);
    await prisma.agentWithdrawal.deleteMany({ where: { agentId: agent.agent.id } });
    await prisma.agentTransaction.deleteMany({ where: { agentId: agent.agent.id } });
    await prisma.referral.deleteMany({ where: { agentId: agent.agent.id } });
  }
  for (const game of games) {
    await prisma.gamePlayer.deleteMany({ where: { gameId: game.id } }).catch(() => {});
    await prisma.game.delete({ where: { id: game.id } }).catch(() => {});
  }
  for (const user of referredUsers) {
    await prisma.agentTransaction.deleteMany({ where: { referenceUserId: user.id } }).catch(() => {});
    await prisma.transaction.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await prisma.referral.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  }
  for (const agent of agents) {
    await prisma.agent.delete({ where: { id: agent.agent.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: agent.user.id } }).catch(() => {});
  }
  for (const user of users) {
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  }
}

test('non-agents, inactive agents and banned agents are denied the bot menu', async () => {
  const player = await makeUser();
  const inactive = await makeAgent({ isActive: false });
  const banned = await makeAgent({ isBanned: true });
  try {
    const playerStart = await send(player.telegramId, '/agent');
    assert.equal(playerStart.handled, true);
    assert.equal(playerStart.replies[0].text, AGENT_LINK_PROMPT_TEXT);
    assert.equal(playerStart.replies[0].reply_markup.keyboard[0][0].request_contact, true);

    for (const telegramId of [inactive.telegramId, banned.telegramId]) {
      const start = await send(telegramId, '/agent');
      assert.equal(start.handled, true);
      assert.equal(start.replies[0].text, AGENT_DENIED_TEXT);
      assert.equal(start.replies[0].reply_markup, undefined);
    }

    for (const telegramId of [player.telegramId, inactive.telegramId, banned.telegramId]) {
      for (const label of Object.values(AGENT_MENU)) {
        const result = await send(telegramId, label);
        assert.equal(result.handled, true);
        assert.equal(result.replies[0].text, AGENT_DENIED_TEXT);
        assert.equal(result.replies[0].reply_markup, undefined);
      }
    }

    // Unrelated chat text is not handled by the agent menu.
    const ignored = await send(player.telegramId, 'hello');
    assert.equal(ignored.handled, false);
  } finally {
    await cleanup({ users: [player], agents: [inactive, banned] });
  }
});

test('an active agent gets the Amharic menu, overview, marketing link and portal link', async () => {
  const ctx = await makeAgent({ balance: 12345, totalEarned: 50000, activeReferrals: 2 });
  try {
    const menu = await send(ctx.telegramId, '/agent');
    assert.equal(menu.handled, true);
    const welcome = menu.replies[0];
    assert.match(welcome.text, /የኤጀንት ምናሌ/);
    assert.match(welcome.text, /123\.45 ብር/);
    assert.match(welcome.text, /\/agent/);
    const buttons = welcome.reply_markup.keyboard.flat().map((button) => button.text);
    for (const label of Object.values(AGENT_MENU)) assert.ok(buttons.includes(label));
    assert.equal(welcome.reply_markup.is_persistent, true);

    const overview = await send(ctx.telegramId, AGENT_MENU.OVERVIEW);
    assert.equal(overview.handled, true);
    assert.match(overview.replies[0].text, /ጠቅላላ ገቢ: 500\.00 ብር/);
    assert.match(overview.replies[0].text, /ያለው ኮሚሽን: 123\.45 ብር/);
    assert.match(overview.replies[0].text, /በእያንዳንዱ ካርድ ግዢ \(በጥሬ ገንዘብ\): 0\.50 ብር/);
    assert.match(overview.replies[0].text, /በቦናስ ገንዘብ የተገዛ ካርድ ኮሚሽን አይከፍልም/);
    assert.match(overview.replies[0].text, /ጠቅላላ ተጠሪዎች: 0/);

    const marketing = await send(ctx.telegramId, AGENT_MENU.MARKETING);
    const marketingReply = marketing.replies[0];
    const link = `https://t.me/etioricabingo_bot?start=${ctx.agent.referralCode}`;
    assert.ok(marketingReply.text.includes(link));
    assert.match(marketingReply.text, /ማስታወቂያ/);
    assert.ok(marketingReply.reply_markup.inline_keyboard[0][0].url.startsWith('https://t.me/share/url?'));

    const portal = await send(ctx.telegramId, AGENT_MENU.PORTAL);
    assert.match(portal.replies[0].text, /https:\/\/bingo\.test\/agent/);
    assert.equal(portal.replies[0].reply_markup.inline_keyboard[0][0].url, 'https://bingo.test/agent');

    const close = await send(ctx.telegramId, AGENT_MENU.CLOSE);
    assert.equal(close.replies[0].reply_markup.remove_keyboard, true);
    assert.match(close.replies[0].text, /\/agent/);
  } finally {
    await cleanup({ agents: [ctx] });
  }
});

test('referrals and earnings menus show only the agent data with masked names', async () => {
  const ctx = await makeAgent({ balance: 5000, totalEarned: 50 });
  let referred;
  let game;
  try {
    referred = await makeUser();
    await prisma.user.update({ where: { id: referred.id }, data: { firstName: 'Abebe', hasPlayed: true } });
    await prisma.referral.create({ data: { agentId: ctx.agent.id, userId: referred.id } });
    await prisma.transaction.create({
      data: { userId: referred.id, type: 'deposit', amount: 10000, status: 'completed' },
    });
    game = await prisma.game.create({ data: { stake: 2000, status: 'ENDED' } });
    await prisma.gamePlayer.create({ data: { gameId: game.id, userId: referred.id, cards: '[]' } });
    await prisma.agentTransaction.create({
      data: {
        agentId: ctx.agent.id,
        type: 'card_purchase_commission',
        amount: 50,
        referenceUserId: referred.id,
        status: 'completed',
      },
    });
    await prisma.agent.update({ where: { id: ctx.agent.id }, data: { activeReferralCount: 1 } });

    const referrals = await send(ctx.telegramId, AGENT_MENU.REFERRALS);
    const referralsText = referrals.replies[0].text;
    assert.match(referralsText, /A\*\*\*\* — 🟢 ንቁ/);
    assert.match(referralsText, /1 ጨዋታ/);
    assert.match(referralsText, /100\.00 ብር ተቀማጭ/);
    assert.match(referralsText, /0\.50 ብር/);
    assert.doesNotMatch(referralsText, /Abebe/);

    const earnings = await send(ctx.telegramId, AGENT_MENU.EARNINGS);
    const earningsText = earnings.replies[0].text;
    assert.match(earningsText, /\+0\.50 ብር — የካርድ ግዢ ኮሚሽን \(ተጠናቅቋል\)/);
    assert.match(earningsText, /A\*\*\*\*/);
    assert.doesNotMatch(earningsText, /Abebe/);
  } finally {
    await cleanup({ agents: [ctx], referredUsers: referred ? [referred] : [], games: game ? [game] : [] });
  }
});

test('agent withdrawal flow inside the bot validates input and creates one pending request', async () => {
  const ctx = await makeAgent({ balance: 10000, totalEarned: 10000 });
  const chatId = ctx.telegramId;
  try {
    const start = await send(chatId, AGENT_MENU.WITHDRAW);
    assert.match(start.replies[0].text, /ዝቅተኛ የወጪ መጠን: 50\.00 ብር/);
    assert.match(start.replies[0].text, /መጠን በብር ይላኩ/);

    const belowMin = await send(chatId, '10');
    assert.match(belowMin.replies[0].text, /ዝቅተኛው የወጪ መጠን 50\.00 ብር/);
    assert.equal(await prisma.agentWithdrawal.count({ where: { agentId: ctx.agent.id } }), 0);

    const amount = await send(chatId, '60');
    assert.match(amount.replies[0].text, /💵 መጠን: 60\.00 ብር/);
    assert.match(amount.replies[0].text, /1\. Telebirr/);

    const bank = await send(chatId, '1');
    assert.match(bank.replies[0].text, /ባንክ\/ዋሌት: Telebirr/);
    assert.match(bank.replies[0].text, /የአካውንት ቁጥር/);

    const account = await send(chatId, '0911223344');
    assert.match(account.replies[0].text, /ባለቤት ሙሉ ስም/);

    const name = await send(chatId, 'Test Agent');
    assert.match(name.replies[0].text, /Test Agent/);
    assert.match(name.replies[0].text, /አረጋግጥ/);

    const confirm = await send(chatId, 'አረጋግጥ');
    assert.match(confirm.replies[0].text, /✅ የወጪ ጥያቄዎ ተልኳል/);
    assert.match(confirm.replies[0].text, /40\.00 ብር/);

    const withdrawal = await prisma.agentWithdrawal.findFirst({ where: { agentId: ctx.agent.id } });
    assert.ok(withdrawal);
    assert.equal(withdrawal.amount, 6000);
    assert.equal(withdrawal.bank, 'Telebirr');
    assert.equal(withdrawal.accountNumber, '0911223344');
    assert.equal(withdrawal.accountName, 'Test Agent');
    assert.equal(withdrawal.status, 'PENDING');
    const freshAgent = await prisma.agent.findUnique({ where: { id: ctx.agent.id } });
    assert.equal(freshAgent.commissionBalance, 4000);
    const ledger = await prisma.agentTransaction.findFirst({
      where: { agentId: ctx.agent.id, type: 'withdrawal' },
    });
    assert.equal(ledger.amount, -6000);
    assert.equal(ledger.status, 'pending');

    // A pending request blocks starting a second withdrawal from the bot.
    const again = await send(chatId, AGENT_MENU.WITHDRAW);
    assert.match(again.replies[0].text, /በመጠባበቅ ላይ ነው/);
    assert.equal((await send(chatId, '60')).handled, false);
  } finally {
    clearAgentDraft(chatId);
    await cleanup({ agents: [ctx] });
  }
});

test('the agent menu keyboard holds the exact Amharic labels', () => {
  const labels = agentMenuKeyboard().keyboard.flat().map((button) => button.text);
  assert.deepEqual(labels, [
    AGENT_MENU.OVERVIEW,
    AGENT_MENU.REFERRALS,
    AGENT_MENU.EARNINGS,
    AGENT_MENU.WITHDRAW,
    AGENT_MENU.MARKETING,
    AGENT_MENU.PORTAL,
    AGENT_MENU.CLOSE,
  ]);
});
