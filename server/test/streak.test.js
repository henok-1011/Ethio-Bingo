import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STREAK_TIERS,
  dayGap,
  dayKey,
  nextStreakState,
  pickSegmentIndex,
  streakDayNumber,
  streakTierList,
  tierForWeeks,
  tierIndexForWeeks,
} from '../src/streak.js';

test('a streak day turns over at midnight in Addis Ababa', () => {
  // 20:59 UTC is 23:59 in Addis Ababa; one minute later it is a new day.
  assert.equal(dayKey(new Date('2026-12-04T20:59:00Z')), '2026-12-04');
  assert.equal(dayKey(new Date('2026-12-04T21:00:00Z')), '2026-12-05');
  assert.equal(dayKey(new Date('2026-12-04T09:30:00Z')), '2026-12-04');
});

test('day gaps are whole calendar days, including across months', () => {
  assert.equal(dayGap('2026-12-04', '2026-12-04'), 0);
  assert.equal(dayGap('2026-12-04', '2026-12-05'), 1);
  assert.equal(dayGap('2026-12-31', '2027-01-02'), 2);
  assert.equal(dayGap('2026-03-01', '2026-02-28'), -1);
});

test('playing on consecutive days extends the streak', () => {
  const next = nextStreakState({ count: 4, lastDay: '2026-12-03', freezes: 1 }, '2026-12-04');
  assert.equal(next.changed, true);
  assert.equal(next.count, 5);
  assert.equal(next.usedFreeze, false);
  assert.equal(next.freezes, 1);
});

test('playing twice in one day does not count twice', () => {
  const next = nextStreakState({ count: 4, lastDay: '2026-12-04', freezes: 1 }, '2026-12-04');
  assert.equal(next.changed, false);
  assert.equal(next.count, 4);
});

test('one missed day spends a freeze and keeps the streak alive', () => {
  const next = nextStreakState({ count: 12, lastDay: '2026-12-02', freezes: 2 }, '2026-12-04');
  assert.equal(next.changed, true);
  assert.equal(next.count, 13);
  assert.equal(next.usedFreeze, true);
  assert.equal(next.freezes, 1);
});

test('a missed day without a freeze restarts the day count at one', () => {
  const next = nextStreakState({ count: 12, lastDay: '2026-12-02', freezes: 0 }, '2026-12-04');
  assert.equal(next.count, 1);
  assert.equal(next.reset, true);
});

test('a freeze cannot cover a two-day gap', () => {
  const next = nextStreakState({ count: 9, lastDay: '2026-12-01', freezes: 2 }, '2026-12-04');
  assert.equal(next.count, 1);
  assert.equal(next.usedFreeze, false);
  assert.equal(next.freezes, 2);
});

test('the first ever play starts at day one', () => {
  const next = nextStreakState({ count: 0, lastDay: null, freezes: 0 }, '2026-12-04');
  assert.equal(next.changed, true);
  assert.equal(next.count, 1);
});

test('week day numbers wrap after seven and day seven completes the week', () => {
  assert.equal(streakDayNumber(0), 0);
  assert.equal(streakDayNumber(1), 1);
  assert.equal(streakDayNumber(7), 7);
  assert.equal(streakDayNumber(8), 1);
  assert.equal(streakDayNumber(15), 1);
});

test('the weighted wheel always lands inside its segments', () => {
  const weights = [26, 22, 17, 13, 10, 6, 4, 2];
  assert.equal(pickSegmentIndex(weights, () => 0), 0);
  assert.equal(pickSegmentIndex(weights, () => 0.999999), 7);
  for (let i = 0; i < 500; i += 1) {
    const index = pickSegmentIndex(weights);
    assert.ok(index >= 0 && index < weights.length);
  }
  // The low four segments carry 78 of 100 weight.
  assert.equal(weights.slice(0, 4).reduce((sum, w) => sum + w, 0), 78);
});

test('every tier has eight ascending segments and a bigger ceiling than the last', () => {
  assert.equal(STREAK_TIERS.length, 10);
  let previousMax = 0;
  for (const tier of STREAK_TIERS) {
    assert.equal(tier.segments.length, 8);
    const sorted = [...tier.segments].sort((a, b) => a - b);
    assert.deepEqual(tier.segments, sorted);
    const max = Math.max(...tier.segments);
    assert.ok(max > previousMax, `${tier.name} ceiling did not grow`);
    previousMax = max;
  }
});

test('tier progression caps at Master and never goes negative', () => {
  assert.equal(tierForWeeks(0).name, 'Bronze');
  assert.equal(tierForWeeks(4).name, 'Platinum');
  assert.equal(tierForWeeks(9).name, 'Master');
  assert.equal(tierForWeeks(30).name, 'Master');
  assert.equal(tierIndexForWeeks(-3), 0);
  assert.equal(streakTierList().length, 10);
});
