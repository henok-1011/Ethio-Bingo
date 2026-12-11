import { Prisma } from '@prisma/client';
import { prisma } from './db.js';
import { getSettings } from './settings.js';
import { sendTelegramText } from './telegram.js';

export const CHAT_ID_RE = /^-?\d{5,20}$/;
export const TG_USERNAME_RE = /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/;

/**
 * Who receives admin alerts: the `alertChatIds` setting (editable in the admin
 * panel) plus the optional ALERT_CHAT_IDS env var. Each entry is a numeric
 * Telegram chat ID (send /myid to the bot) or an @username of someone who has
 * used the bot. Usernames are looked up in the User table at send time.
 */
export function alertTargets() {
  const raw = `${getSettings().alertChatIds || ''},${process.env.ALERT_CHAT_IDS || ''}`;
  const entries = raw.split(/[\s,;]+/).filter(Boolean);
  const ids = entries.filter((v) => CHAT_ID_RE.test(v));
  const usernames = entries
    .filter((v) => !CHAT_ID_RE.test(v) && TG_USERNAME_RE.test(v))
    .map((v) => v.replace(/^@/, '').toLowerCase());
  return { ids: [...new Set(ids)], usernames: [...new Set(usernames)] };
}

/** Numeric chat IDs only (no database lookup). */
export function alertChatIds() {
  return alertTargets().ids.slice(0, 10);
}

/** All chat IDs to alert, with @usernames resolved to their Telegram IDs. */
export async function resolveAlertChatIds() {
  const { ids, usernames } = alertTargets();
  const all = new Set(ids);
  if (usernames.length) {
    try {
      const rows = await prisma.$queryRaw`
        SELECT "telegramId", "username" FROM "User"
        WHERE lower("username") IN (${Prisma.join(usernames)})`;
      const found = new Set();
      for (const row of rows) {
        if (CHAT_ID_RE.test(String(row.telegramId))) all.add(String(row.telegramId));
        found.add(String(row.username).toLowerCase());
      }
      const missing = usernames.filter((u) => !found.has(u));
      if (missing.length) {
        console.warn(`[alerts] not found in the bot's users yet: @${missing.join(', @')} (they must press Start in the bot)`);
      }
    } catch (err) {
      console.error('[alerts] username lookup failed:', err.message);
    }
  }
  return [...all].slice(0, 10);
}

/** Send one alert to every admin chat. Never throws. */
export async function sendAdminAlert(text) {
  const ids = await resolveAlertChatIds();
  if (!ids.length) {
    console.warn('[alerts] no alert chat IDs configured:', String(text).split('\n')[0]);
    return 0;
  }
  let sent = 0;
  for (const id of ids) {
    try {
      if (await sendTelegramText(id, text)) sent += 1;
    } catch (err) {
      console.error(`[alerts] could not message ${id}:`, err.message);
    }
  }
  return sent;
}

const money = (santim) =>
  `${(Number(santim || 0) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB`;

function playerLabel(user) {
  if (!user) return 'unknown player';
  const name = user.firstName || user.username || `#${user.id}`;
  const handle = user.username ? ` (@${user.username})` : '';
  const phone = user.phone ? `, phone …${String(user.phone).replace(/\D/g, '').slice(-4)}` : ', no phone';
  return `${name}${handle}, player #${user.id}${phone}`;
}

/** Alert for a deposit the automatic checks would not credit. */
export function depositReviewAlert(deposit, user, parsed, reason) {
  const lines = [
    '🔎 Deposit needs checking',
    `Deposit #${deposit.id} · ${playerLabel(user)}`,
    `Why: ${reason || deposit.reviewNote || 'Could not verify automatically.'}`,
  ];
  if (parsed) {
    lines.push(
      '',
      'Receipt says:',
      `• Amount: ${money(parsed.amountSantim)}${parsed.totalPaidSantim ? ` (payer paid ${money(parsed.totalPaidSantim)})` : ''}`,
      `• From: ${parsed.payerName || '?'} ${parsed.payerPhone ? `(${parsed.payerPhone})` : ''}`.trim(),
      `• To: ${parsed.receiverName || '?'} ${parsed.receiverAccount ? `(${parsed.receiverAccount})` : ''}`.trim(),
      `• Paid: ${parsed.paidAt || '?'} · Status: ${parsed.status || '?'}`,
      `• Number: ${parsed.invoiceNo || parsed.reference || deposit.txRef}`,
    );
  }
  if (deposit.receiptUrl) lines.push('', deposit.receiptUrl);
  lines.push('', 'Approve or reject it in the admin panel → Deposits.');
  return sendAdminAlert(lines.join('\n'));
}
