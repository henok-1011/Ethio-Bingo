// Links an existing Telegram account to an existing agent record. The phone
// number comes from a Telegram contact share, so the sender must own it.
import { prisma } from './db.js';

const NUMERIC_TELEGRAM_ID = /^\d+$/;

/** True for a real Telegram user ID (positive digits), not a synthetic agent ID. */
export function isTelegramUserId(value) {
  return NUMERIC_TELEGRAM_ID.test(String(value || '').trim());
}

/** Canonical Ethiopian phone format (09xxxxxxxx / 07xxxxxxxx), or ''. */
export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('251')) digits = digits.slice(3);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length !== 9 || (digits[0] !== '9' && digits[0] !== '7')) return '';
  return `0${digits}`;
}

function profileFrom(from = {}) {
  return {
    username: from?.username || null,
    firstName: from?.first_name || null,
  };
}

async function findUnlinkedCandidates(tx, normalizedPhone) {
  const agents = await tx.agent.findMany({
    where: { isActive: true, user: { isBanned: false } },
    include: { user: true },
  });
  return agents.filter(
    (agent) =>
      !isTelegramUserId(agent.user.telegramId) &&
      normalizePhone(agent.user.phone) === normalizedPhone,
  );
}

/**
 * Link a Telegram account to the unlinked active agent that has the same
 * phone number. Returns { linked, already?, merged?, agent?, user?, reason? }.
 * If the Telegram account is already a player, the agent record and agent
 * wallet move to that player user so the player history stays intact.
 */
export async function linkAgentByVerifiedPhone({ telegramId, phone, from = null }) {
  const id = String(telegramId || '').trim();
  const normalizedPhone = normalizePhone(phone);
  if (!isTelegramUserId(id) || !normalizedPhone) {
    return { linked: false, reason: 'invalid_input' };
  }

  return prisma.$transaction(async (tx) => {
    const telegramUser = await tx.user.findUnique({
      where: { telegramId: id },
      include: { agent: true },
    });
    if (telegramUser?.isBanned) return { linked: false, reason: 'banned' };
    if (telegramUser?.agent) {
      if (telegramUser.agent.isActive) {
        return { linked: true, already: true, agent: telegramUser.agent, user: telegramUser };
      }
      return { linked: false, reason: 'inactive_agent' };
    }

    const candidates = await findUnlinkedCandidates(tx, normalizedPhone);
    if (!candidates.length) return { linked: false, reason: 'no_agent_match' };
    if (candidates.length > 1) return { linked: false, reason: 'ambiguous_phone' };

    const candidate = candidates[0];
    const synthetic = candidate.user;
    const profile = profileFrom(from);

    if (telegramUser) {
      // Keep the player account and its history; add the agent wallet items.
      await tx.transaction.updateMany({
        where: { userId: synthetic.id },
        data: { userId: telegramUser.id },
      });
      await tx.deposit.updateMany({
        where: { userId: synthetic.id },
        data: { userId: telegramUser.id },
      });
      await tx.withdrawal.updateMany({
        where: { userId: synthetic.id },
        data: { userId: telegramUser.id },
      });
      await tx.gamePlayer.updateMany({
        where: { userId: synthetic.id },
        data: { userId: telegramUser.id },
      });

      const linkedUser = await tx.user.update({
        where: { id: telegramUser.id },
        data: {
          role: 'agent',
          phone: telegramUser.phone || synthetic.phone || null,
          username: profile.username || telegramUser.username,
          firstName: telegramUser.firstName || profile.firstName || synthetic.firstName || null,
          balance: telegramUser.balance + synthetic.balance,
          bonusBalance: telegramUser.bonusBalance + synthetic.bonusBalance,
          derash: telegramUser.derash + synthetic.derash,
        },
      });
      await tx.user.update({
        where: { id: synthetic.id },
        data: { role: 'player', balance: 0, bonusBalance: 0, derash: 0 },
      });
      await tx.agent.update({ where: { id: candidate.id }, data: { userId: linkedUser.id } });
      return {
        linked: true,
        merged: true,
        agent: { ...candidate, userId: linkedUser.id },
        user: linkedUser,
      };
    }

    const linkedUser = await tx.user.update({
      where: { id: synthetic.id },
      data: {
        telegramId: id,
        role: 'agent',
        username: profile.username || synthetic.username,
        firstName: synthetic.firstName || profile.firstName || null,
      },
    });
    const linkedAgent = await tx.agent.findUnique({
      where: { id: candidate.id },
      include: { user: true },
    });
    return { linked: true, merged: false, agent: linkedAgent, user: linkedUser };
  });
}
