import { prisma } from './db.js';
import { getSettings } from './settings.js';
import { emitToUser } from './realtime.js';
import { openAppMarkup, sendTelegramText } from './telegram.js';

/**
 * Deposit bonus rules. The bonus is a share of a verified deposit, credited to
 * the play-only bonus balance: it can buy cards but can never be withdrawn.
 */
export function depositBonusPercent(settings = getSettings()) {
  if (!settings || String(settings.depositBonusEnabled ?? '1') === '0') return 0;
  const percent = Number(settings.depositBonusPercent ?? 20);
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return Math.min(100, percent);
}

/** Bonus in santim for a deposit in santim, rounded to the nearest santim. */
export function depositBonusSantim(depositAmountSantim, settings = getSettings()) {
  const amount = Math.max(0, Math.round(Number(depositAmountSantim) || 0));
  const percent = depositBonusPercent(settings);
  if (!amount || !percent) return 0;
  return Math.round((amount * percent) / 100);
}

function formatAmount(santim) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(
    Number(santim || 0) / 100,
  );
}

/** Telegram message for a player whose deposit earned a play-only bonus. */
export function depositBonusText(name, bonusSantim, depositSantim, percent) {
  const safeName =
    String(name || 'Player')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 40) || 'Player';
  const bonus = formatAmount(bonusSantim);
  const deposit = formatAmount(depositSantim);
  const rate = Number(percent) || 0;
  return (
    `ሰላም ${safeName}! 🎁\n\n` +
    `${deposit} ብር አስገብተዋል። የ${rate}% የተቀማጭ ቦናስ ${bonus} ብር የመጫወቻ ቦናስ ተጨምሯል። ` +
    `ይህን ቦናስ ለካርድ መግዛት ብቻ ይጠቀሙበት፤ ከሂሳብ ማውጣት አይቻልም። መልካም ጨዋታ! 🎱\n\n` +
    `Selam ${safeName}! Your ${deposit} birr deposit is confirmed. ` +
    `A ${rate}% deposit bonus added ${bonus} birr to your play-only balance. ` +
    `Use it to buy cards; it cannot be withdrawn. Good game! 🎉`
  );
}

/** Ledger row for a deposit bonus, kept next to the deposit transaction. */
export function depositBonusLedger({
  userId,
  bonus,
  percent,
  depositAmountSantim,
  depositId = null,
  txRef = null,
}) {
  const deposit = Math.max(0, Math.round(Number(depositAmountSantim) || 0)) / 100;
  return {
    userId,
    type: 'bonus',
    amount: bonus,
    status: 'completed',
    reference: txRef ? `deposit_bonus:${txRef}` : 'deposit_bonus',
    meta: `${percent}% deposit bonus on a ${deposit} ETB deposit (play-only)${
      depositId ? ` deposit:${depositId}` : ''
    }`,
  };
}

/**
 * Credit the current deposit bonus. Pass `tx` to keep the credit in the same
 * database write as the deposit it belongs to.
 */
export async function creditDepositBonus({
  userId,
  depositAmountSantim,
  depositId = null,
  txRef = null,
  tx = null,
}) {
  const percent = depositBonusPercent();
  const bonus = depositBonusSantim(depositAmountSantim);
  if (bonus <= 0) return { bonus: 0, percent };
  const client = tx || prisma;
  await client.user.update({
    where: { id: userId },
    data: { bonusBalance: { increment: bonus } },
  });
  await client.transaction.create({
    data: depositBonusLedger({ userId, bonus, percent, depositAmountSantim, depositId, txRef }),
  });
  return { bonus, percent };
}

/**
 * Push the celebration event to the player's open Mini App. Balance itself is
 * pushed by the caller, so this only carries the bonus details.
 */
export async function announceDepositBonus(userId, { bonus, percent, depositAmountSantim, depositId = null }) {
  if (!(bonus > 0)) return null;
  // The money is already credited; a failed lookup must not turn the deposit
  // request into an error. The balance event from the caller is enough then.
  const user = await prisma.user
    .findUnique({
      where: { id: userId },
      select: { bonusBalance: true, telegramId: true, firstName: true },
    })
    .catch(() => null);
  emitToUser(userId, 'deposit_bonus', {
    bonus,
    percent,
    depositAmount: Math.max(0, Math.round(Number(depositAmountSantim) || 0)),
    depositId,
    bonusBalance: user?.bonusBalance ?? 0,
    at: new Date().toISOString(),
  });

  // The Telegram message is a courtesy; a bot or network failure must never
  // affect the deposit that is already credited.
  if (user?.telegramId) {
    void sendTelegramText(
      user.telegramId,
      depositBonusText(user.firstName, bonus, depositAmountSantim, percent),
      { reply_markup: openAppMarkup() },
    ).catch((err) => console.error('[deposit-bonus] telegram message failed', err.message));
  }
  return user?.bonusBalance ?? 0;
}
