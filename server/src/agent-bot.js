// Agent menu inside the Telegram bot. Replies are in Amharic, access is limited
// to active agents linked to the sender's Telegram account, and withdrawal
// requests use the same business rules as the web agent portal.
import { prisma } from './db.js';
import { getSettings } from './settings.js';
import { BANKS, requestAgentWithdrawal } from './wallet.js';
import { agentCardCommissionSantim, referralLinkFor } from './agents.js';
import { maskName } from './util.js';

export const AGENT_MENU = Object.freeze({
  OVERVIEW: '📊 አጠቃላይ መረጃ',
  REFERRALS: '👥 ተጠሪዎቼ',
  EARNINGS: '💰 ገቢዎቼ',
  WITHDRAW: '📤 ወጪ ማድረግ',
  MARKETING: '📣 ማስታወቂያ',
  PORTAL: '🌐 የኤጀንት ድረ-ገጽ',
  CLOSE: '❌ ምናሌ ዝጋ',
});

const MENU_ACTIONS = new Map([
  [AGENT_MENU.OVERVIEW, 'overview'],
  [AGENT_MENU.REFERRALS, 'referrals'],
  [AGENT_MENU.EARNINGS, 'earnings'],
  [AGENT_MENU.WITHDRAW, 'withdraw'],
  [AGENT_MENU.MARKETING, 'marketing'],
  [AGENT_MENU.PORTAL, 'portal'],
  [AGENT_MENU.CLOSE, 'close'],
]);

export const AGENT_DENIED_TEXT = '🔒 ይህ አገልግሎት ለኤጀንቶች ብቻ ነው።';
export const AGENT_LINK_PROMPT_TEXT =
  '🔒 ይህ አገልግሎት ለኤጀንቶች ብቻ ነው።\n\n' +
  'የኤጀንት መለያ ካለዎት፣ ከታች ያለውን አዝራር ተጭነው የተመዘገበውን የስልክ ቁጥርዎን ያጋሩ።';

const SHARE_PHONE_LABEL = '📱 ስልክ ቁጥር አጋራ';
const CANCEL_WORDS = new Set(['ይቅር', 'ሰርዝ', 'cancel', 'ተው']);
const CONFIRM_WORDS = new Set(['አረጋግጥ', 'አረጋግጡ', 'confirm', 'yes', 'እወ', 'እሺ']);

const EARN_LABEL_AM = {
  card_purchase_commission: 'የካርድ ግዢ ኮሚሽን',
  card_purchase_reversal: 'የካርድ መመለስ ቅናሽ',
  deposit_bonus: 'የተቀማጭ ቦነስ (የቀድሞ)',
  activity_bonus: 'የእንቅስቃሴ ቦነስ (የቀድሞ)',
  gameplay_commission: 'የጨዋታ ኮሚሽን (የቀድሞ)',
  withdrawal: 'ወጪ',
  adjustment: 'ማስተካከያ',
};

const STATUS_AM = {
  pending: 'በመጠባበቅ',
  completed: 'ተጠናቅቋል',
  approved: 'ጸድቋል',
  rejected: 'ተወድቋል',
  reversed: 'ተመልሷል',
};

// chatId -> { step, amountSantim, bank, accountNumber, accountName }
const drafts = new Map();
// Chats that asked to link an agent account and wait for a contact share.
const pendingAgentLinks = new Set();

const pad2 = (value) => String(value).padStart(2, '0');

/** Calendar date in Ethiopia (UTC+3), formatted YYYY-MM-DD. */
function addisDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const local = new Date(date.getTime() + 3 * 3_600_000);
  return `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())}`;
}

export function etbText(santim) {
  return `${(Number(santim || 0) / 100).toFixed(2)} ብር`;
}

function signedEtb(santim) {
  const value = Number(santim || 0);
  return `${value >= 0 ? '+' : '−'}${etbText(Math.abs(value))}`;
}

export function portalUrl() {
  const base = String(process.env.PUBLIC_URL || 'http://localhost:5173').replace(/\/+$/, '');
  return `${base}/agent`;
}

export function agentMenuKeyboard() {
  return {
    keyboard: [
      [{ text: AGENT_MENU.OVERVIEW }, { text: AGENT_MENU.REFERRALS }],
      [{ text: AGENT_MENU.EARNINGS }, { text: AGENT_MENU.WITHDRAW }],
      [{ text: AGENT_MENU.MARKETING }, { text: AGENT_MENU.PORTAL }],
      [{ text: AGENT_MENU.CLOSE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function portalInlineKeyboard(buttonText = '🌐 የኤጀንት ድረ-ገጽ ይክፈቱ') {
  const url = portalUrl();
  if (!/^https:\/\//i.test(url)) return undefined;
  return { inline_keyboard: [[{ text: buttonText, url }]] };
}

function bankPrompt() {
  return (
    '🏦 የባንክ ወይም የዋሌት አይነት ይምረጡ። ቁጥሩን ይላኩ፦\n' +
    BANKS.map((bank, index) => `${index + 1}. ${bank}`).join('\n')
  );
}

function marketingMessages(link) {
  return [
    `🎱 Ethio Bingo — በቴሌግራም ላይ ቢንጎ ተጫውተው እውነተኛ ገንዘብ ያሸንፉ! በዚህ ሊንክ ይቀላቀሉ: ${link}`,
    `🎉 በእያንዳንዱ ዙር እውነተኛ የገንዘብ ሽልማት! በእኔ የግብዣ ሊንክ ተመዝግበው መጫወት ይጀምሩ: ${link}`,
    `🎱 Ethio Bingo — play live bingo and win real ETB! Join with my link: ${link}`,
  ];
}

/** Returns the active agent linked to this Telegram account, or null. */
export async function findActiveAgent(telegramId) {
  const id = String(telegramId || '');
  if (!id) return null;
  const user = await prisma.user.findUnique({
    where: { telegramId: id },
    include: { agent: true },
  });
  if (!user || user.isBanned || !user.agent || !user.agent.isActive) return null;
  return { user, agent: user.agent };
}

function buildWelcome(agent, user) {
  const name = user?.firstName || user?.username || 'ኤጀንት';
  return {
    text:
      '📊 የኤጀንት ምናሌ\n\n' +
      `ሰላም ${name}! 👋\n` +
      `🔑 ኮድ: ${agent.referralCode}\n` +
      `💵 ያለው ኮሚሽን: ${etbText(agent.commissionBalance)}\n\n` +
      `ከታች ካሉት አዝራሮች ይምረጡ።\n` +
      `🌐 የኤጀንት ድረ-ገጽ: ${portalUrl()}`,
    reply_markup: agentMenuKeyboard(),
  };
}

/** Welcome reply with the agent keyboard, or null for non-agents. */
export async function agentMenuWelcome(telegramId) {
  const identity = await findActiveAgent(telegramId);
  if (!identity) return null;
  return buildWelcome(identity.agent, identity.user);
}

async function loadOverview(agentId) {
  const settings = getSettings();
  const [agent, referralCount, pending] = await Promise.all([
    prisma.agent.findUnique({
      where: { id: agentId },
      include: { user: { select: { firstName: true, username: true } } },
    }),
    prisma.referral.count({ where: { agentId } }),
    prisma.agentWithdrawal.aggregate({
      where: { agentId, status: 'PENDING' },
      _sum: { amount: true },
    }),
  ]);
  if (!agent) return null;
  return {
    agent,
    name: agent.user?.firstName || agent.user?.username || 'ኤጀንት',
    referralCount,
    pendingWithdrawals: pending._sum.amount || 0,
    cardCommission: agentCardCommissionSantim(settings),
  };
}

async function loadReferrals(agentId, limit = 10) {
  const [total, referrals] = await Promise.all([
    prisma.referral.count({ where: { agentId } }),
    prisma.referral.findMany({
      where: { agentId },
      include: { user: { select: { id: true, firstName: true, username: true, hasPlayed: true } } },
      orderBy: { id: 'desc' },
      take: limit,
    }),
  ]);
  const userIds = referrals.map((r) => r.userId);
  let deposits = [];
  let games = [];
  let commissions = [];
  if (userIds.length) {
    [deposits, games, commissions] = await Promise.all([
      prisma.transaction.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, type: 'deposit', status: 'completed' },
        _sum: { amount: true },
      }),
      prisma.gamePlayer.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds } },
        _count: { gameId: true },
      }),
      prisma.agentTransaction.groupBy({
        by: ['referenceUserId'],
        where: { agentId, referenceUserId: { in: userIds } },
        _sum: { amount: true },
      }),
    ]);
  }
  const rows = referrals.map((r) => ({
    userId: r.userId,
    name: maskName(r.user?.firstName || r.user?.username || 'ተጠሪ'),
    joinedAt: r.createdAt,
    active: r.user?.hasPlayed,
    totalDeposits: deposits.find((d) => d.userId === r.userId)?._sum.amount || 0,
    gamesPlayed: games.find((g) => g.userId === r.userId)?._count.gameId || 0,
    commissionEarned: commissions.find((c) => c.referenceUserId === r.userId)?._sum.amount || 0,
  }));
  return { total, rows, hasMore: total > rows.length };
}

async function loadEarnings(agentId, limit = 10) {
  const [agent, transactions] = await Promise.all([
    prisma.agent.findUnique({ where: { id: agentId }, select: { commissionBalance: true } }),
    prisma.agentTransaction.findMany({
      where: { agentId },
      include: { referenceUser: { select: { firstName: true, username: true } } },
      orderBy: { id: 'desc' },
      take: limit + 1,
    }),
  ]);
  return {
    balance: agent?.commissionBalance || 0,
    rows: transactions.slice(0, limit),
    hasMore: transactions.length > limit,
  };
}

async function loadWithdrawState(agentId) {
  const [agent, pending, history] = await Promise.all([
    prisma.agent.findUnique({ where: { id: agentId }, select: { id: true, commissionBalance: true } }),
    prisma.agentWithdrawal.findFirst({
      where: { agentId, status: 'PENDING' },
      orderBy: { id: 'desc' },
    }),
    prisma.agentWithdrawal.findMany({
      where: { agentId },
      orderBy: { id: 'desc' },
      take: 5,
    }),
  ]);
  return { agent, pending, history };
}

function overviewText(data) {
  const { agent, name, referralCount, pendingWithdrawals, cardCommission } = data;
  return (
    '📊 አጠቃላይ መረጃ\n\n' +
    `👤 ኤጀንት: ${name}\n` +
    `🔑 ኮድ: ${agent.referralCode}\n\n` +
    `👥 ጠቅላላ ተጠሪዎች: ${referralCount}\n` +
    `⚡ ንቁ ተጠሪዎች: ${agent.activeReferralCount}\n` +
    `💰 ጠቅላላ ገቢ: ${etbText(agent.totalEarned)}\n` +
    `💵 ያለው ኮሚሽን: ${etbText(agent.commissionBalance)}\n` +
    `⏳ በመጠባበቅ ላይ ያለ ወጪ: ${etbText(pendingWithdrawals)}\n` +
    `🎟️ በእያንዳንዱ ካርድ ግዢ (በጥሬ ገንዘብ): ${etbText(cardCommission)}\n\n` +
    'ℹ️ ኮሚሽን የሚገኘው ተጠሪዎ ካርድ በጥሬ ገንዘብ ሲገዛ ብቻ ነው። በቦናስ ገንዘብ የተገዛ ካርድ ኮሚሽን አይከፍልም። ካርዱ ከተመለሰ ኮሚሽኑ ይቀነሳል።'
  );
}

function referralsText({ total, rows, hasMore, link }) {
  if (!rows.length) {
    return (
      '👥 ተጠሪዎቼ\n\n' +
      'እስካሁን ተጠሪ የለዎትም።\n' +
      `🔗 የእርስዎ ሊንክ: ${link}\n` +
      'ይህን ሊንክ አጋርተው አዲስ ተጠሪዎችን ያግኙ።'
    );
  }
  const lines = [`👥 ተጠሪዎቼ (${total})`, ''];
  rows.forEach((row, index) => {
    lines.push(
      `${index + 1}. ${row.name} — ${row.active ? '🟢 ንቁ' : '🆕 አዲስ'}`,
      `   📅 ${addisDate(row.joinedAt)} · 🎮 ${row.gamesPlayed} ጨዋታ · 💳 ${etbText(row.totalDeposits)} ተቀማጭ`,
      `   💰 ኮሚሽን: ${etbText(row.commissionEarned)}`,
    );
  });
  if (hasMore) {
    lines.push('', 'ℹ️ የመጨረሻ 10 ተጠሪዎች ብቻ ናቸው። ሙሉ ዝርዝሩን በድረ-ገጹ ይመልከቱ።');
  }
  return lines.join('\n');
}

function earningsText({ balance, rows, hasMore }) {
  if (!rows.length) {
    return (
      '💰 ገቢዎቼ\n\n' +
      'እስካሁን ገቢ የለዎትም።\n' +
      'የሪፈራል ሊንክዎን አጋርተው ገቢ ይጀምሩ።'
    );
  }
  const lines = ['💰 ገቢዎቼ', '', `💵 ያለው ኮሚሽን: ${etbText(balance)}`, ''];
  rows.forEach((row, index) => {
    const label = EARN_LABEL_AM[row.type] || row.type;
    const status = STATUS_AM[String(row.status || '').toLowerCase()] || row.status;
    const source = row.referenceUser
      ? ` · 👤 ${maskName(row.referenceUser.firstName || row.referenceUser.username || 'ተጠሪ')}`
      : '';
    lines.push(
      `${index + 1}. ${signedEtb(row.amount)} — ${label} (${status})`,
      `   📅 ${addisDate(row.createdAt)}${source}`,
    );
  });
  if (hasMore) {
    lines.push('', 'ℹ️ የመጨረሻ 10 ገቢዎች ብቻ ናቸው። ሙሉ መዝገቡን በድረ-ገጹ ይመልከቱ።');
  }
  return lines.join('\n');
}

function withdrawSummaryText({ agent, pending, history, minWithdraw }) {
  const lines = [
    '📤 ወጪ ማድረግ',
    '',
    `💵 ያለው ኮሚሽን: ${etbText(agent?.commissionBalance || 0)}`,
    `📉 ዝቅተኛ የወጪ መጠን: ${etbText(minWithdraw)}`,
  ];
  if (pending) lines.push(`⏳ በመጠባበቅ ላይ: ${etbText(pending.amount)}`);
  lines.push('');
  if (history.length) {
    lines.push('🧾 የቅርብ ወጪ ጥያቄዎች:');
    for (const withdrawal of history) {
      const status = STATUS_AM[String(withdrawal.status || '').toLowerCase()] || withdrawal.status;
      lines.push(`• ${etbText(withdrawal.amount)} — ${status} — ${addisDate(withdrawal.createdAt)}`);
    }
  } else {
    lines.push('🧾 እስካሁን የወጪ ጥያቄ የለዎትም።');
  }
  return lines.join('\n');
}

function withPortalButton(reply, buttonText) {
  const keyboard = portalInlineKeyboard(buttonText);
  if (keyboard) reply.reply_markup = keyboard;
  return reply;
}

async function handleMenuAction(action, { agent, chatId }) {
  if (action === 'overview') {
    const data = await loadOverview(agent.id);
    if (!data) return [{ text: AGENT_DENIED_TEXT }];
    return [{ text: overviewText(data) }];
  }

  if (action === 'referrals') {
    const data = await loadReferrals(agent.id, 10);
    const reply = {
      text: referralsText({
        ...data,
        link: referralLinkFor(agent.referralCode),
      }),
    };
    if (data.hasMore) withPortalButton(reply, '🌐 ሙሉ ዝርዝሩን በድረ-ገጽ ይመልከቱ');
    return [reply];
  }

  if (action === 'earnings') {
    const data = await loadEarnings(agent.id, 10);
    const reply = { text: earningsText(data) };
    if (data.hasMore) withPortalButton(reply, '🌐 ሙሉ መዝገቡን በድረ-ገጽ ይመልከቱ');
    return [reply];
  }

  if (action === 'withdraw') {
    const settings = getSettings();
    const minWithdraw = Number(settings.agentMinWithdraw);
    const state = await loadWithdrawState(agent.id);
    const balance = Number(state.agent?.commissionBalance || 0);
    let text = withdrawSummaryText({ ...state, minWithdraw });
    if (state.pending) {
      drafts.delete(chatId);
      text +=
        '\n\n⏳ ቀድሞ ያስገቡት የወጪ ጥያቄ በመጠባበቅ ላይ ነው። እስኪጸድቅ ወይም እስኪወድቅ ድረስ አዲስ ጥያቄ ማስገባት አይችሉም።';
    } else if (balance < minWithdraw) {
      drafts.delete(chatId);
      text += `\n\n❌ በቂ ኮሚሽን የለዎትም። ዝቅተኛው የወጪ መጠን ${etbText(minWithdraw)} ነው።`;
    } else {
      drafts.set(chatId, { step: 'amount' });
      text +=
        '\n\n💵 የሚፈልጉትን መጠን በብር ይላኩ (ለምሳሌ: 100)።\nለመተው «ይቅር» ይላኩ።';
    }
    return [{ text }];
  }

  if (action === 'marketing') {
    const link = referralLinkFor(agent.referralCode);
    const messages = marketingMessages(link);
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(messages[0])}`;
    return [
      {
        text:
          '📣 ማስታወቂያና ማጋራት\n\n' +
          `🔑 ኮድዎ: ${agent.referralCode}\n` +
          `🔗 የእርስዎ ሊንክ:\n${link}\n\n` +
          'ከታች ያሉትን ጽሑፎች ቅዳተው ያጋሩ (ጽሑፉን ተጭነው ይያዙ)፦\n\n' +
          messages.map((message, index) => `${index + 1}. ${message}`).join('\n\n'),
        reply_markup: {
          inline_keyboard: [[{ text: '📤 በቴሌግራም አጋራ', url: shareUrl }]],
        },
      },
    ];
  }

  if (action === 'portal') {
    const url = portalUrl();
    const reply = {
      text:
        '🌐 የኤጀንት ድረ-ገጽ\n\n' +
        `የኤጀንት ፖርታልዎን በአሳሽ ይክፈቱ፦\n${url}\n\n` +
        'በኢሜይልዎና በይለፍ ቃልዎ ይግቡ። ሁሉንም ገቢዎችና ታሪክ በዚያ ማየት ይችላሉ።',
    };
    return [withPortalButton(reply)];
  }

  if (action === 'close') {
    drafts.delete(chatId);
    return [
      {
        text: '✅ የኤጀንት ምናሌ ተዘግቷል። እንደገና ለመክፈት /agent ይላኩ።',
        reply_markup: { remove_keyboard: true },
      },
    ];
  }

  return [];
}

async function handleDraftInput(chatId, text, { agent, user }) {
  const lower = text.toLowerCase();
  if (CANCEL_WORDS.has(lower)) {
    drafts.delete(chatId);
    return [{ text: '✅ የወጪ ጥያቄው ተሰርዟል።' }];
  }

  const draft = drafts.get(chatId);
  if (!draft) {
    return [{ text: 'እባክዎ ከምናሌ ይምረጡ።', reply_markup: agentMenuKeyboard() }];
  }

  const settings = getSettings();
  const minWithdraw = Number(settings.agentMinWithdraw);

  if (draft.step === 'amount') {
    const cleaned = text
      .replace(/ብር|birr|etb/gi, '')
      .replace(/[,፣\s]/g, '');
    const amount = Number(cleaned);
    const fresh = await prisma.agent.findUnique({
      where: { id: agent.id },
      select: { commissionBalance: true, isActive: true },
    });
    if (!fresh || !fresh.isActive) {
      drafts.delete(chatId);
      return [{ text: AGENT_DENIED_TEXT }];
    }
    if (!cleaned || !Number.isFinite(amount) || amount <= 0) {
      return [{ text: '❌ ትክክለኛ የብር መጠን ይላኩ (ለምሳሌ: 100)።' }];
    }
    const amountSantim = Math.round(amount * 100);
    if (amountSantim < minWithdraw) {
      return [
        {
          text: `❌ ዝቅተኛው የወጪ መጠን ${etbText(minWithdraw)} ነው። እባክዎ ትልቅ መጠን ይላኩ።`,
        },
      ];
    }
    if (amountSantim > fresh.commissionBalance) {
      return [
        {
          text: `❌ በቂ ኮሚሽን የለዎትም። ያለዎት ${etbText(fresh.commissionBalance)} ነው።`,
        },
      ];
    }
    drafts.set(chatId, { step: 'bank', amountSantim });
    return [{ text: `💵 መጠን: ${etbText(amountSantim)}\n\n${bankPrompt()}` }];
  }

  if (draft.step === 'bank') {
    let bank = null;
    if (/^\d+$/.test(text)) {
      const index = Number(text) - 1;
      if (index >= 0 && index < BANKS.length) bank = BANKS[index];
    } else {
      bank = BANKS.find((name) => name.toLowerCase() === lower) || null;
    }
    if (!bank) {
      return [{ text: `❌ ትክክለኛ ቁጥር ወይም የባንክ ስም ይምረጡ።\n\n${bankPrompt()}` }];
    }
    drafts.set(chatId, { ...draft, step: 'accountNumber', bank });
    return [{ text: `🏦 ባንክ/ዋሌት: ${bank}\n\n🔢 የአካውንት ቁጥርዎን ይላኩ።` }];
  }

  if (draft.step === 'accountNumber') {
    const accountNumber = text.replace(/\s+/g, '');
    if (accountNumber.length < 5) {
      return [{ text: '❌ ትክክለኛ የአካውንት ቁጥር ይላኩ (ቢያንስ 5 አሃዞች)።' }];
    }
    drafts.set(chatId, { ...draft, step: 'accountName', accountNumber });
    return [{ text: '👤 የአካውንት ባለቤት ሙሉ ስም ይላኩ።' }];
  }

  if (draft.step === 'accountName') {
    const accountName = text.replace(/\s+/g, ' ').trim();
    if (accountName.length < 2) {
      return [{ text: '❌ የአካውንት ባለቤት ሙሉ ስም ይላኩ።' }];
    }
    drafts.set(chatId, { ...draft, step: 'confirm', accountName });
    return [
      {
        text:
          '📋 እባክዎ መረጃውን ያረጋግጡ፦\n\n' +
          `💵 መጠን: ${etbText(draft.amountSantim)}\n` +
          `🏦 ባንክ/ዋሌት: ${draft.bank}\n` +
          `🔢 አካውንት ቁጥር: ${draft.accountNumber}\n` +
          `👤 ባለቤት: ${accountName}\n\n` +
          'ለማረጋገጥ «አረጋግጥ» ይላኩ።\nለመሰርዝ «ሰርዝ» ይላኩ።',
      },
    ];
  }

  if (draft.step === 'confirm') {
    if (!CONFIRM_WORDS.has(lower)) {
      return [{ text: 'ለማረጋገጥ «አረጋግጥ» ወይም ለመሰርዝ «ሰርዝ» ይላኩ።' }];
    }
    const freshIdentity = await findActiveAgent(String(user.telegramId));
    if (!freshIdentity) {
      drafts.delete(chatId);
      return [{ text: AGENT_DENIED_TEXT }];
    }
    try {
      const withdrawal = await requestAgentWithdrawal(freshIdentity.agent, {
        amountSantim: draft.amountSantim,
        bank: draft.bank,
        accountNumber: draft.accountNumber,
        accountName: draft.accountName,
      });
      drafts.delete(chatId);
      const updated = await prisma.agent.findUnique({
        where: { id: freshIdentity.agent.id },
        select: { commissionBalance: true },
      });
      return [
        {
          text:
            '✅ የወጪ ጥያቄዎ ተልኳል።\n\n' +
            `💵 መጠን: ${etbText(withdrawal.amount)}\n` +
            `🏦 ${withdrawal.bank}\n` +
            `🔢 ${withdrawal.accountNumber}\n` +
            `👤 ${withdrawal.accountName}\n\n` +
            '⏳ አስተዳዳሪ እስኪያጸድቀው ይጠብቁ።\n' +
            `💵 ያለዎት ኮሚሽን: ${etbText(updated?.commissionBalance || 0)}`,
        },
      ];
    } catch (err) {
      drafts.delete(chatId);
      let message = '❌ የወጪ ጥያቄ ማስገባት አልተቻለም። እባክዎ እንደገና ይሞክሩ።';
      if (/pending approval/i.test(err.message)) {
        message = '⏳ ቀድሞ የወጪ ጥያቄ በመጠባበቅ ላይ ነው።';
      } else if (/Insufficient/i.test(err.message)) {
        message = '❌ በቂ ኮሚሽን የለዎትም።';
      } else if (/Minimum/i.test(err.message)) {
        message = `❌ ዝቅተኛው የወጪ መጠን ${etbText(minWithdraw)} ነው።`;
      } else {
        console.error('[agent-bot] withdrawal failed:', err.message);
      }
      return [{ text: message }];
    }
  }

  drafts.delete(chatId);
  return [{ text: '✅ የወጪ ጥያቄው ተሰርዟል።' }];
}

export function clearAgentDraft(chatId) {
  if (chatId === undefined || chatId === null) return;
  drafts.delete(String(chatId));
}

export function agentLinkKeyboard() {
  return {
    keyboard: [[{ text: SHARE_PHONE_LABEL, request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

export function markAgentLinkPending(chatId) {
  if (chatId === undefined || chatId === null) return;
  pendingAgentLinks.add(String(chatId));
}

export function takeAgentLinkPending(chatId) {
  if (chatId === undefined || chatId === null) return false;
  const key = String(chatId);
  const pending = pendingAgentLinks.has(key);
  pendingAgentLinks.delete(key);
  return pending;
}

/**
 * Handles one incoming message for the agent menu, or returns
 * { handled: false, replies: [] } when the message is not for the agent bot.
 * Non-agents who try /agent or type a menu label get a denial, never data.
 */
export async function handleAgentBotMessage(message) {
  const from = message?.from;
  const chat = message?.chat;
  if (!from || !chat) return { handled: false, replies: [] };
  if (chat.type && chat.type !== 'private') return { handled: false, replies: [] };

  const chatId = String(chat.id);
  const text = String(message.text || '').trim();
  const command = text.split(/\s+/)[0].split('@')[0].toLowerCase();
  const isAgentCommand = command === '/agent';
  const menuAction = MENU_ACTIONS.get(text);
  const hasDraft = drafts.has(chatId);
  if (!isAgentCommand && !menuAction && !hasDraft) return { handled: false, replies: [] };

  const identity = await findActiveAgent(String(from.id));
  if (!identity) {
    drafts.delete(chatId);
    if (isAgentCommand) {
      const existing = await prisma.user.findUnique({
        where: { telegramId: String(from.id) },
        include: { agent: true },
      });
      if (existing?.isBanned || (existing?.agent && !existing.agent.isActive)) {
        return { handled: true, replies: [{ text: AGENT_DENIED_TEXT }] };
      }
      markAgentLinkPending(chatId);
      return {
        handled: true,
        replies: [{ text: AGENT_LINK_PROMPT_TEXT, reply_markup: agentLinkKeyboard() }],
      };
    }
    return { handled: true, replies: [{ text: AGENT_DENIED_TEXT }] };
  }
  const { agent, user } = identity;

  if (isAgentCommand || menuAction) {
    drafts.delete(chatId);
    if (isAgentCommand) return { handled: true, replies: [buildWelcome(agent, user)] };
    return { handled: true, replies: await handleMenuAction(menuAction, { agent, user, chatId }) };
  }

  return { handled: true, replies: await handleDraftInput(chatId, text, identity) };
}
