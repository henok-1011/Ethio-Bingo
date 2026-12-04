import { prisma } from './db.js';
import { getSettings } from './settings.js';
import { emitToUser } from './realtime.js';

/**
 * Daily streak with a weekly tier ladder.
 *
 * A streak day counts when a player buys at least one card in a round that
 * actually runs. Each counted day draws one wheel segment from the player's
 * current tier; the prize is play-only bonus money (bonusBalance) so the wheel
 * can never be cashed out. Completing all seven days promotes the tier, and
 * tiers never go down — a missed day only resets the day count.
 *
 * Day boundaries use Africa/Addis_Ababa (UTC+3, no DST), so a "day" here is a
 * real Ethiopian calendar day no matter where the server runs.
 */

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const STREAK_DAYS = 7;
export const MAX_FREEZES = 2;

// Eight segments per wheel. The low four land 78% of the time, so the average
// payout stays near 7-54 ETB while the displayed ceiling still feels big.
export const STREAK_WEIGHTS = [26, 22, 17, 13, 10, 6, 4, 2];

export const STREAK_TIERS = [
  {
    id: 'bronze',
    name: 'Bronze',
    color: '#c07a3e',
    accent: '#7c4a20',
    segments: [2, 3, 5, 7, 10, 15, 25, 50],
  },
  {
    id: 'silver',
    name: 'Silver',
    color: '#b9c2cc',
    accent: '#78838f',
    segments: [2, 4, 7, 10, 14, 20, 35, 70],
  },
  {
    id: 'gold',
    name: 'Gold',
    color: '#e8b64c',
    accent: '#a97b16',
    segments: [3, 5, 9, 13, 19, 28, 50, 90],
  },
  {
    id: 'diamond',
    name: 'Diamond',
    color: '#6fd0e8',
    accent: '#2b8fa8',
    segments: [4, 6, 11, 16, 23, 34, 60, 115],
  },
  {
    id: 'platinum',
    name: 'Platinum',
    color: '#d8dbe2',
    accent: '#8b93a3',
    segments: [5, 8, 13, 20, 29, 43, 75, 145],
  },
  {
    id: 'emerald',
    name: 'Emerald',
    color: '#34c48b',
    accent: '#147a52',
    segments: [6, 10, 17, 25, 37, 55, 95, 180],
  },
  {
    id: 'ruby',
    name: 'Ruby',
    color: '#e8556d',
    accent: '#a01f33',
    segments: [7, 12, 20, 30, 45, 66, 115, 225],
  },
  {
    id: 'sapphire',
    name: 'Sapphire',
    color: '#4f7ce8',
    accent: '#24418f',
    segments: [9, 15, 25, 38, 55, 80, 140, 280],
  },
  {
    id: 'amethyst',
    name: 'Amethyst',
    color: '#a679e8',
    accent: '#5f3a9e',
    segments: [11, 18, 31, 47, 68, 100, 175, 350],
  },
  {
    id: 'master',
    name: 'Master',
    color: '#ffcc4d',
    accent: '#b8860b',
    segments: [13, 22, 37, 56, 82, 120, 210, 430],
  },
];

function pad(value) {
  return String(value).padStart(2, '0');
}

/** YYYY-MM-DD for the Ethiopian day that contains `date`. */
export function dayKey(date = new Date()) {
  const shifted = new Date(date.getTime() + EAT_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/** Whole days from `fromKey` to `toKey`; negative when `toKey` is earlier. */
export function dayGap(fromKey, toKey) {
  const [fromYear, fromMonth, fromDay] = String(fromKey).split('-').map(Number);
  const [toYear, toMonth, toDay] = String(toKey).split('-').map(Number);
  const from = Date.UTC(fromYear, fromMonth - 1, fromDay);
  const to = Date.UTC(toYear, toMonth - 1, toDay);
  return Math.round((to - from) / DAY_MS);
}

/**
 * The next streak state after a counted play on `today`.
 *
 * `gap === 1` continues the streak. `gap === 2` (exactly one missed day) spends
 * a freeze and continues. Anything longer starts over at day one; the tier is
 * never touched here.
 */
export function nextStreakState(state, today) {
  const count = Math.max(0, Math.floor(Number(state?.count) || 0));
  const freezes = Math.max(0, Math.floor(Number(state?.freezes) || 0));
  const lastDay = state?.lastDay || null;

  if (lastDay === today) {
    return { changed: false, count, freezes, usedFreeze: false, reset: false };
  }
  if (!lastDay || count <= 0) {
    return { changed: true, count: 1, freezes, usedFreeze: false, reset: false };
  }
  const gap = dayGap(lastDay, today);
  if (gap === 1) {
    return { changed: true, count: count + 1, freezes, usedFreeze: false, reset: false };
  }
  if (gap === 2 && freezes > 0) {
    return { changed: true, count: count + 1, freezes: freezes - 1, usedFreeze: true, reset: false };
  }
  return { changed: true, count: 1, freezes, usedFreeze: false, reset: true };
}

/** 1..7 inside the current week; 0 before the first counted day. */
export function streakDayNumber(count) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return 0;
  return ((n - 1) % STREAK_DAYS) + 1;
}

export function tierForWeeks(weeks) {
  const index = Math.max(0, Math.min(STREAK_TIERS.length - 1, Math.floor(Number(weeks) || 0)));
  return STREAK_TIERS[index];
}

export function tierIndexForWeeks(weeks) {
  return Math.max(0, Math.min(STREAK_TIERS.length - 1, Math.floor(Number(weeks) || 0)));
}

/** Weighted pick. Returns the segment index, not the prize. */
export function pickSegmentIndex(weights = STREAK_WEIGHTS, random = Math.random) {
  const total = weights.reduce((sum, weight) => sum + Math.max(0, Number(weight) || 0), 0);
  if (total <= 0) return 0;
  let roll = Math.min(0.999999999, Math.max(0, Number(random()) || 0)) * total;
  for (let index = 0; index < weights.length; index += 1) {
    roll -= Math.max(0, Number(weights[index]) || 0);
    if (roll < 0) return index;
  }
  return weights.length - 1;
}

/** Public tier list for the in-app ladder dropdown. */
export function streakTierList() {
  return STREAK_TIERS.map((tier, index) => ({
    index,
    id: tier.id,
    name: tier.name,
    color: tier.color,
    accent: tier.accent,
    segments: tier.segments,
    min: Math.min(...tier.segments),
    max: Math.max(...tier.segments),
    week: index + 1,
  }));
}

function rewardPayload(reward) {
  if (!reward) return null;
  const tier = tierForWeeks(reward.tierIndex);
  return {
    id: reward.id,
    day: reward.day,
    tierIndex: tierIndexForWeeks(reward.tierIndex),
    tierName: tier.name,
    tierColor: tier.color,
    tierAccent: tier.accent,
    segments: tier.segments,
    weights: STREAK_WEIGHTS,
    segmentIndex: reward.segmentIndex,
    prize: reward.prize,
    dayNumber: reward.dayNumber,
    // Master is the ceiling, so a completed week there keeps the badge and
    // must not advertise a promotion that does not exist.
    tierUp: reward.tierUp && reward.tierIndex < STREAK_TIERS.length - 1,
    tierAfter: tierForWeeks(reward.tierIndex + (reward.tierUp ? 1 : 0)).name,
  };
}

/** Everything the player client needs to draw the streak bar and wheel. */
export async function getStreakSummary(userId) {
  const today = dayKey();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      streakCount: true,
      longestStreak: true,
      lastStreakDay: true,
      tierWeeks: true,
      streakFreezes: true,
    },
  });
  if (!user) return null;

  const enabled = String(getSettings().streakEnabled ?? '1') === '1';
  const tierIndex = tierIndexForWeeks(user.tierWeeks);
  const tier = STREAK_TIERS[tierIndex];
  const dayNumber = streakDayNumber(user.streakCount);
  const pendingRow = enabled
    ? await prisma.streakReward.findFirst({
        where: { userId, revealed: false },
        orderBy: { id: 'desc' },
      })
    : null;

  return {
    enabled,
    today,
    playedToday: user.lastStreakDay === today,
    streakCount: user.streakCount,
    longestStreak: Math.max(user.longestStreak, user.streakCount),
    dayNumber,
    weekLabel: tierIndex + 1,
    daysLeft: user.streakCount > 0 ? STREAK_DAYS - dayNumber : STREAK_DAYS,
    freezes: user.streakFreezes,
    maxFreezes: MAX_FREEZES,
    tier: {
      index: tierIndex,
      id: tier.id,
      name: tier.name,
      color: tier.color,
      accent: tier.accent,
      segments: tier.segments,
      weights: STREAK_WEIGHTS,
      min: Math.min(...tier.segments),
      max: Math.max(...tier.segments),
    },
    tiers: streakTierList(),
    pending: rewardPayload(pendingRow),
  };
}

/**
 * Counts today's play and draws the wheel prize. Safe to call on every card
 * purchase: only the first play of the day changes anything, and the unique
 * (userId, day) row is the final guard against a double credit.
 */
export async function recordStreakPlay(userId) {
  if (String(getSettings().streakEnabled ?? '1') !== '1') return null;

  const today = dayKey();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      streakCount: true,
      longestStreak: true,
      lastStreakDay: true,
      tierWeeks: true,
      streakFreezes: true,
    },
  });
  if (!user) return null;

  const next = nextStreakState(
    { count: user.streakCount, lastDay: user.lastStreakDay, freezes: user.streakFreezes },
    today,
  );
  if (!next.changed) return getStreakSummary(userId);

  const tierIndex = tierIndexForWeeks(user.tierWeeks);
  const tier = STREAK_TIERS[tierIndex];
  const segmentIndex = pickSegmentIndex(STREAK_WEIGHTS);
  const prize = tier.segments[segmentIndex] * 100;
  const dayNumber = streakDayNumber(next.count);
  const tierUp = dayNumber === STREAK_DAYS;
  const nextTierWeeks = tierUp
    ? Math.min(STREAK_TIERS.length - 1, user.tierWeeks + 1)
    : tierIndexForWeeks(user.tierWeeks);
  const nextFreezes = tierUp
    ? Math.min(MAX_FREEZES, Math.max(0, next.freezes) + 1)
    : Math.max(0, next.freezes);

  try {
    await prisma.$transaction(async (tx) => {
      // A wheel the player never opened is not worth replaying days later, so
      // retire it before the new one becomes the single pending result.
      await tx.streakReward.updateMany({
        where: { userId, revealed: false },
        data: { revealed: true },
      });
      // Claim the day first. A duplicate here means another request already
      // paid this player today, so the whole transaction rolls back.
      await tx.streakReward.create({
        data: { userId, day: today, tierIndex, dayNumber, prize, segmentIndex, tierUp },
      });
      await tx.user.update({
        where: { id: userId },
        data: {
          streakCount: next.count,
          longestStreak: Math.max(user.longestStreak, next.count),
          lastStreakDay: today,
          tierWeeks: nextTierWeeks,
          streakFreezes: nextFreezes,
          bonusBalance: { increment: prize },
        },
      });
      await tx.transaction.create({
        data: {
          userId,
          type: 'bonus',
          amount: prize,
          status: 'completed',
          reference: `streak:${today}`,
          meta: `daily streak wheel · tier ${tier.name} · day ${dayNumber}/7${tierUp ? ' · week complete' : ''}`,
        },
      });
    });
  } catch (err) {
    if (err?.code === 'P2002') return getStreakSummary(userId);
    throw err;
  }

  const summary = await getStreakSummary(userId);
  const fresh = await prisma.user.findUnique({
    where: { id: userId },
    select: { balance: true, bonusBalance: true },
  });
  if (fresh) {
    emitToUser(userId, 'balance', { balance: fresh.balance, bonusBalance: fresh.bonusBalance });
  }
  emitToUser(userId, 'streak', summary);
  return summary;
}

/** Marks the pending wheel result as seen so it is not shown again. */
export async function revealStreak(userId, day = null) {
  await prisma.streakReward.updateMany({
    where: { userId, revealed: false, ...(day ? { day: String(day) } : {}) },
    data: { revealed: true },
  });
  return getStreakSummary(userId);
}
