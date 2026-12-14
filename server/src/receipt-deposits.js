import { prisma } from './db.js';
import { getSettings } from './settings.js';
import { AppError } from './util.js';
import { emitToUser } from './realtime.js';
import { classifyReceiptLink, extractReceiptLink, hashReceiptLink, verifyReceiptLink } from './receipts.js';
import { relayConfigured, relayOnline } from './relay.js';
import { depositReviewAlert } from './alerts.js';
import { sendTelegramText } from './telegram.js';
import { announceDepositBonus, creditDepositBonus } from './deposit-bonus.js';

// While the relay phone is offline, Telebirr re-checks wait for it instead of
// using up their attempts; after this long they go to manual review anyway.
const RELAY_WAIT_MAX_MS = Number(process.env.RELAY_WAIT_MAX_MS || 6 * 3_600_000);

const RETRY_MAX = Math.max(1, Number(process.env.RECEIPT_RETRY_MAX || 5));
const RETRY_BASE_MS = Math.max(5000, Number(process.env.RECEIPT_RETRY_BASE_MS || 60_000));

export function getReceiptRetrySettings() {
  return { maxRetries: RETRY_MAX, baseDelayMs: RETRY_BASE_MS };
}

/**
 * Exponential backoff for automatic receipt re-checks. `attempts` is the number
 * of failed checks already recorded for the deposit.
 */
export function retrySchedule({ attempts, maxRetries = RETRY_MAX, baseDelayMs = RETRY_BASE_MS, maxDelayMs = 3_600_000 }) {
  const made = Math.max(0, Number(attempts) || 0);
  const limit = Math.max(1, Number(maxRetries) || 1);
  if (made >= limit) return { retry: false, delayMs: 0 };
  const delay = Math.min(maxDelayMs, Math.max(0, Number(baseDelayMs) || 0) * 2 ** Math.max(0, made - 1));
  return { retry: true, delayMs: delay };
}

function receiptSnapshot(parsed) {
  if (!parsed) return null;
  return JSON.stringify({
    provider: parsed.provider,
    reference: parsed.reference,
    amountSantim: parsed.amountSantim,
    currency: parsed.currency,
    status: parsed.status,
    invoiceNo: parsed.invoiceNo || null,
    totalPaidSantim: parsed.totalPaidSantim || null,
    serviceFeeSantim: parsed.serviceFeeSantim || null,
    payerName: parsed.payerName,
    payerPhone: parsed.payerPhone || null,
    payerAccountType: parsed.payerAccountType || null,
    receiverName: parsed.receiverName,
    receiverAccount: parsed.receiverAccount,
    paidAt: parsed.paidAt,
    paidAtIso: parsed.paidAtIso || null,
  }).slice(0, 4000);
}

/** Payer numbers from this player's approved deposits (learned trust). */
async function knownPayersFor(userId) {
  const rows = await prisma.deposit.findMany({
    where: { userId, status: 'VERIFIED', receiptData: { not: null } },
    select: { receiptData: true },
    orderBy: { id: 'desc' },
    take: 100,
  });
  const payers = new Set();
  for (const row of rows) {
    try {
      const phone = JSON.parse(row.receiptData)?.payerPhone;
      if (phone) payers.add(phone);
    } catch {
      // old snapshot without JSON: ignore
    }
  }
  return [...payers];
}

function alertReview(deposit, user, parsed, reason) {
  depositReviewAlert(deposit, user, parsed, reason).catch((err) =>
    console.error('[deposits] review alert failed', err.message),
  );
}

function tellPlayer(user, text) {
  if (!user?.telegramId) return;
  sendTelegramText(user.telegramId, text).catch(() => {});
}

export async function verifyReceiptDeposit(user, rawInput) {
  if (user.isBanned) throw new AppError('This account is suspended.', 403);

  // Refuse an already-submitted Telebirr transaction before opening the receipt.
  const target = classifyReceiptLink(extractReceiptLink(rawInput));
  if (target.kind === 'telebirr') {
    // Older deposits were stored under a link fingerprint; match those by link too.
    const seen = await prisma.deposit.findFirst({
      where: {
        OR: [
          { txRef: target.reference },
          { receiptUrl: { contains: target.reference } },
          { providerRef: target.reference },
        ],
      },
      select: { id: true },
    });
    if (seen) throw new AppError('This transaction has already been submitted.', 409);
  }

  const submittedAt = new Date();
  const knownPayers = await knownPayersFor(user.id);
  const verification = await verifyReceiptLink(rawInput, { user, submittedAt, knownPayers });
  const parsed = verification.parsed;
  const settings = getSettings();
  const maxAutoVerify = Number(settings.maxAutoVerify) || 0;
  const amount = parsed?.amountSantim || 0;
  const overLimit = amount > maxAutoVerify;
  const needsReview = verification.needsReview || overLimit || amount <= 0;

  // Use the provider's transaction reference when we could read the receipt.
  // Otherwise fall back to a hash of the link: links like CBE PDF receipts have
  // no readable reference, and the same link must never be submitted twice.
  // Telebirr: always the transaction number from the link (the checks require
  // the receipt to show the same number), even when the receipt could not be
  // read yet. A deposit saved under a link fingerprint could be claimed again
  // with the bare transaction number.
  const reference = String(
    (target.kind === 'telebirr' ? target.reference : null) ||
      parsed?.reference ||
      hashReceiptLink(verification.receiptUrl || rawInput),
  ).slice(0, 100);
  const txRef = reference;

  const existing = await prisma.deposit.findUnique({ where: { txRef } });
  if (existing) {
    throw new AppError('This transaction has already been submitted.', 409);
  }

  const reason = [
    verification.reason,
    overLimit ? `Amount exceeds the auto-verify limit (${maxAutoVerify / 100} ETB).` : null,
  ]
    .filter(Boolean)
    .join(' ');

  // Over-limit deposits need a human. Everything else that failed for a
  // transient reason gets a few automatic re-checks first.
  const retryable = Boolean(needsReview && !overLimit && verification.retryable && verification.receiptUrl);

  let deposit;
  let depositBonus = { bonus: 0, percent: 0 };
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const created = await tx.deposit.create({
        data: {
          userId: user.id,
          amount,
          provider: verification.provider || 'unknown',
          txRef,
          providerRef: parsed?.receiptNo || null,
          paymentMethod: verification.provider || null,
          receiptUrl: verification.receiptUrl,
          receiptData: receiptSnapshot(parsed),
          status: needsReview ? 'PENDING_REVIEW' : 'VERIFIED',
          reviewNote: needsReview ? reason || 'Could not verify this receipt automatically.' : null,
          verifiedAt: needsReview ? null : new Date(),
          autoRetry: retryable,
          nextCheckAt: retryable ? new Date(Date.now() + RETRY_BASE_MS) : null,
        },
      });

      if (!needsReview) {
        await tx.user.update({
          where: { id: user.id },
          data: { balance: { increment: amount } },
        });
        await tx.transaction.create({
          data: {
            userId: user.id,
            type: 'deposit',
            amount,
            status: 'completed',
            reference: txRef,
            meta: `deposit:${created.id}`,
          },
        });
        const bonus = await creditDepositBonus({
          userId: user.id,
          depositAmountSantim: amount,
          depositId: created.id,
          txRef,
          tx,
        });
        return { deposit: created, bonus };
      }
      return { deposit: created, bonus: { bonus: 0, percent: 0 } };
    });
    deposit = outcome.deposit;
    depositBonus = outcome.bonus;
  } catch (err) {
    if (err?.code === 'P2002') {
      throw new AppError('This transaction has already been submitted.', 409);
    }
    throw err;
  }

  if (needsReview) {
    // A definitive failure goes straight to the admins. A transient one (relay
    // busy, receipt page slow) is re-checked first and alerted only if that fails.
    if (!retryable) alertReview(deposit, user, parsed, reason);
    return {
      status: 'pending_review',
      depositId: deposit.id,
      provider: verification.provider,
      txRef,
      amount,
      message: retryable
        ? 'We are still checking this receipt. Your balance will update automatically in a few minutes.'
        : reason
          ? `We could not verify this receipt automatically (${reason}). It was sent to admin review.`
          : 'Your payment was submitted for manual review.',
    };
  }

  const updatedUser = await prisma.user.findUnique({
    where: { id: user.id },
    select: { balance: true, bonusBalance: true },
  });
  emitToUser(user.id, 'balance', {
    balance: updatedUser?.balance ?? 0,
    bonusBalance: updatedUser?.bonusBalance ?? 0,
  });
  if (depositBonus.bonus > 0) {
    await announceDepositBonus(user.id, {
      bonus: depositBonus.bonus,
      percent: depositBonus.percent,
      depositAmountSantim: amount,
      depositId: deposit.id,
    });
  }

  return {
    status: 'verified',
    depositId: deposit.id,
    amount,
    balance: updatedUser?.balance ?? 0,
    bonus: depositBonus.bonus,
    bonusPercent: depositBonus.percent,
    bonusBalance: updatedUser?.bonusBalance ?? 0,
    provider: verification.provider,
    txRef,
    message: `${amount / 100} ETB added to your balance.${
      depositBonus.bonus > 0
        ? ` ${depositBonus.bonus / 100} ETB play-only deposit bonus added.`
        : ''
    }`,
  };
}

/**
 * Re-check deposits that failed for a transient reason. A receipt that is now
 * readable, settled and paid to the platform account is credited exactly like a
 * normal verified deposit; everything else is rescheduled (with backoff) or
 * handed to manual review once the attempts are exhausted.
 */
export async function retryPendingReceiptDeposits({ limit = 10, fetchImpl, now = new Date() } = {}) {
  const settings = getSettings();
  const maxAutoVerify = Number(settings.maxAutoVerify) || 0;
  const pending = await prisma.deposit.findMany({
    where: {
      status: 'PENDING_REVIEW',
      autoRetry: true,
      receiptUrl: { not: null },
      nextCheckAt: { lte: now },
    },
    orderBy: { nextCheckAt: 'asc' },
    take: Math.max(1, Math.min(50, Number(limit) || 10)),
  });

  const result = { checked: 0, credited: 0, rescheduled: 0, exhausted: 0 };

  for (const deposit of pending) {
    const user = await prisma.user.findUnique({ where: { id: deposit.userId } });

    // Telebirr pages need the relay phone. While it is offline, wait for it
    // rather than burning attempts, up to RELAY_WAIT_MAX_MS.
    if (!fetchImpl && deposit.provider === 'telebirr' && relayConfigured() && !relayOnline()) {
      if (now.getTime() - new Date(deposit.createdAt).getTime() < RELAY_WAIT_MAX_MS) {
        await prisma.deposit.update({
          where: { id: deposit.id },
          data: {
            nextCheckAt: new Date(now.getTime() + 60_000),
            reviewNote: 'Waiting for the receipt relay phone to come back online.',
          },
        });
        result.rescheduled += 1;
        continue;
      }
    }

    result.checked += 1;
    let verification;
    try {
      verification = await verifyReceiptLink(deposit.receiptUrl, {
        ...(fetchImpl ? { fetchImpl } : {}),
        user: user || undefined,
        knownPayers: user ? await knownPayersFor(user.id) : [],
        submittedAt: deposit.createdAt,
        relayTimeoutMs: 60_000,
      });
    } catch (err) {
      // Invalid/blocked links can never succeed on a re-check.
      await prisma.deposit.update({
        where: { id: deposit.id },
        data: {
          autoRetry: false,
          nextCheckAt: null,
          reviewNote: `${deposit.reviewNote || 'Receipt could not be read.'} (${err.message})`,
        },
      });
      alertReview(deposit, user, null, err.message);
      result.exhausted += 1;
      continue;
    }

    const parsed = verification.parsed;
    const amount = parsed?.amountSantim || 0;
    const canCredit =
      !verification.needsReview &&
      parsed?.ok &&
      parsed.currency === 'ETB' &&
      amount > 0 &&
      amount <= maxAutoVerify;

    if (!canCredit) {
      const attempts = deposit.retryCount + 1;
      const overLimit = !verification.needsReview && amount > maxAutoVerify;
      // A definitive answer (wrong account, wrong currency) cannot improve on a
      // re-check, so stop retrying and hand it straight to manual review.
      const schedule =
        overLimit || verification.retryable === false
          ? { retry: false, delayMs: 0 }
          : retrySchedule({ attempts, maxRetries: RETRY_MAX, baseDelayMs: RETRY_BASE_MS });
      const note = overLimit
        ? `Amount ${amount / 100} ETB exceeds the auto-verify limit (${maxAutoVerify / 100} ETB).`
        : verification.reason || `Automatic re-check could not verify this receipt (attempt ${attempts}).`;

      await prisma.deposit.update({
        where: { id: deposit.id },
        data: schedule.retry
          ? {
              retryCount: attempts,
              nextCheckAt: new Date(now.getTime() + schedule.delayMs),
              reviewNote: `${note} Re-checking automatically.`,
            }
          : {
              retryCount: attempts,
              autoRetry: false,
              nextCheckAt: null,
              reviewNote: `${note} Automatic re-check failed after ${attempts} attempts; review manually.`,
            },
      });
      if (schedule.retry) {
        result.rescheduled += 1;
      } else {
        result.exhausted += 1;
        alertReview(deposit, user, parsed, note);
      }
      continue;
    }

    const credited = await prisma.$transaction(async (tx) => {
      const updated = await tx.deposit.updateMany({
        where: { id: deposit.id, status: 'PENDING_REVIEW' },
        data: {
          status: 'VERIFIED',
          amount,
          providerRef: parsed.receiptNo || deposit.providerRef,
          receiptData: receiptSnapshot(parsed),
          reviewNote: null,
          autoRetry: false,
          nextCheckAt: null,
          verifiedAt: new Date(),
        },
      });
      if (!updated.count) return false;
      await tx.user.update({
        where: { id: deposit.userId },
        data: { balance: { increment: amount } },
      });
      await tx.transaction.create({
        data: {
          userId: deposit.userId,
          type: 'deposit',
          amount,
          status: 'completed',
          reference: deposit.txRef,
          meta: `deposit:${deposit.id}`,
        },
      });
      const bonus = await creditDepositBonus({
        userId: deposit.userId,
        depositAmountSantim: amount,
        depositId: deposit.id,
        txRef: deposit.txRef,
        tx,
      });
      return bonus;
    });

    if (!credited) continue;
    result.credited += 1;

    const fresh = await prisma.user.findUnique({
      where: { id: deposit.userId },
      select: { balance: true, bonusBalance: true },
    });
    emitToUser(deposit.userId, 'balance', {
      balance: fresh?.balance ?? 0,
      bonusBalance: fresh?.bonusBalance ?? 0,
    });
    tellPlayer(
      user,
      `✅ ${amount / 100} ETB ተቀማጭዎ ተረጋግጧል።\n✅ Your ${amount / 100} ETB deposit is confirmed and added to your balance.`,
    );
    if (credited.bonus > 0) {
      await announceDepositBonus(deposit.userId, {
        bonus: credited.bonus,
        percent: credited.percent,
        depositAmountSantim: amount,
        depositId: deposit.id,
      });
    }
  }

  return result;
}
