import { cardHasBingo, completedPatterns } from './bingo.js';
import { cardHasNumber } from './marking.js';

/**
 * The game counts rows, the two diagonals and the four corners as patterns.
 * These are also the lines used to score how close the forced player is to
 * completing another pattern when no plan is active.
 */
const ROWS = Array.from({ length: 5 }, (_, row) =>
  Array.from({ length: 5 }, (_, col) => [col, row]),
);
const MAIN_DIAGONAL = Array.from({ length: 5 }, (_, i) => [i, i]);
const UPWARD_DIAGONAL = Array.from({ length: 5 }, (_, i) => [i, 4 - i]);
const FOUR_CORNERS = [
  [0, 0],
  [4, 0],
  [0, 4],
  [4, 4],
];

function lineMissing(card, called, line) {
  let missing = 0;
  for (const [col, row] of line) {
    const number = card?.[col]?.[row];
    if (number !== 0 && !called.has(number)) missing += 1;
  }
  return missing;
}

/**
 * Higher scores are better. The forced player's completed pattern count is
 * the main signal; `near` and `progress` break ties between numbers that do
 * not complete a pattern on this call.
 */
function advanceScore(cards, called, candidate) {
  const projected = new Set(called);
  projected.add(candidate);

  let patterns = 0;
  let near = 0;
  let progress = 0;

  for (const card of cards || []) {
    patterns = Math.max(patterns, completedPatterns(card, projected).length);

    // Once a pattern type is already complete, more lines of that type do not
    // help reach a second pattern. Score only lines that can still add one.
    const rowMissing = ROWS.map((line) => lineMissing(card, projected, line));
    const mainMissing = lineMissing(card, projected, MAIN_DIAGONAL);
    const upwardMissing = lineMissing(card, projected, UPWARD_DIAGONAL);
    const cornersMissing = lineMissing(card, projected, FOUR_CORNERS);
    const hasHorizontal = rowMissing.includes(0);

    if (!hasHorizontal) {
      for (const missing of rowMissing) {
        if (missing === 1) near += 1;
        progress += 5 - missing;
      }
    }
    if (mainMissing > 0) {
      if (mainMissing === 1) near += 1;
      progress += 5 - mainMissing;
    }
    if (upwardMissing > 0) {
      if (upwardMissing === 1) near += 1;
      progress += 5 - upwardMissing;
    }
    // Four corners only counts as a pattern while neither diagonal is complete.
    if (mainMissing > 0 && upwardMissing > 0) {
      if (cornersMissing === 1) near += 1;
      progress += 4 - cornersMissing;
    }
  }

  return { patterns, near, progress };
}

/**
 * Counts other real players who would hold two completed patterns with this
 * candidate. The called set is used instead of each player's current marks:
 * a manual player can still tap a called number later, so treating an
 * unmarked number as safe would only postpone the conflict. Bots are excluded:
 * they are held from claiming during a forced round and their cards are never
 * shown to players, so their lines cannot confuse anyone.
 */
function opponentCompletions(players, forcedPlayer, called, projected) {
  let count = 0;
  for (const player of players || []) {
    if (!player || player.isBot || player.id === forcedPlayer.id) continue;
    if (cardHasBingo(player.cards, called)) continue;
    if (cardHasBingo(player.cards, projected)) count += 1;
  }
  return count;
}

function rankTowardWin(a, b) {
  return (
    a.opponentWins - b.opponentWins ||
    b.patterns - a.patterns ||
    b.near - a.near ||
    b.progress - a.progress ||
    a.index - b.index
  );
}

/**
 * Every way a card can reach exactly two patterns: one horizontal row plus a
 * diagonal or the four corners. Both diagonals together count as three
 * patterns, so they are only used when no two-pattern plan is available.
 */
const TWO_PATTERN_PLANS = ROWS.flatMap((row) =>
  [MAIN_DIAGONAL, UPWARD_DIAGONAL, FOUR_CORNERS].map((second) => [...row, ...second]),
);
const THREE_PATTERN_PLAN = [...MAIN_DIAGONAL, ...UPWARD_DIAGONAL];

function lineNumbers(card, cells) {
  const numbers = new Set();
  for (const [col, row] of cells) {
    const number = card?.[col]?.[row];
    if (number) numbers.add(number);
  }
  return numbers;
}

/**
 * Commits the forced player to one finish before the round draws around it.
 *
 * The returned set of numbers is safe as a whole: even after every planned
 * number has been called, no real opponent holds two completed patterns. A
 * card can only win two patterns with at least eight numbers, while two
 * different cards share at most one number per column, so at the start of a
 * round such a plan always exists. Every later draw checks its candidate
 * against this same planned set, so the guarantee survives ordinary filler
 * calls and the forced win can never hand anyone else a bingo.
 *
 * Returns null only when a mid-round override has no safe plan left; callers
 * should then keep the override for the next round.
 */
export function createForcedPlan({ players, forcedPlayer, called = new Set(), random = Math.random }) {
  const calledSet = called instanceof Set ? called : new Set(called || []);
  if (!forcedPlayer || !Array.isArray(forcedPlayer.cards)) return null;

  const plans = [];
  forcedPlayer.cards.forEach((card, cardIndex) => {
    for (const cells of [...TWO_PATTERN_PLANS, THREE_PATTERN_PLAN]) {
      const numbers = lineNumbers(card, cells);
      const projected = new Set([...calledSet, ...numbers]);
      const patterns = completedPatterns(card, projected).length;
      // A plan is only usable if it actually wins the forced player.
      if (patterns < 2) continue;
      const missing = [...numbers].filter((number) => !calledSet.has(number));
      if (!missing.length) continue;
      plans.push({
        cardIndex,
        numbers,
        missing,
        patterns,
        opponentWins: opponentCompletions(players, forcedPlayer, calledSet, projected),
        order: random(),
      });
    }
  });
  if (!plans.length) return null;

  // Opponent safety first, then a clean two-pattern finish, then the fewest
  // numbers left to call.
  plans.sort(
    (a, b) =>
      a.opponentWins - b.opponentWins ||
      (a.patterns > 2 ? 1 : 0) - (b.patterns > 2 ? 1 : 0) ||
      a.missing.length - b.missing.length ||
      a.order - b.order,
  );
  const best = plans[0];
  // Never commit to a plan that already completes a real opponent. The caller
  // queues the override instead of letting somebody else win.
  if (best.opponentWins > 0) return null;

  const finish = best.missing[Math.floor(random() * best.missing.length)] || best.missing[0];
  return {
    numbers: best.numbers,
    finish,
    cardIndex: best.cardIndex,
  };
}

/** Lowest opponent risk first, then the deck's own shuffled (pop) order. */
function rankNatural(a, b) {
  return a.opponentWins - b.opponentWins || b.index - a.index;
}

/**
 * Picks the next number for a committed plan.
 *
 * Every candidate is judged with the whole plan already included, so a filler
 * call can never make the planned finish unsafe later. Planned numbers are
 * always safe and are spread out over the calls before the target; ordinary
 * filler calls keep the forced card away from an early bingo. The final
 * planned number is held for the target call.
 */
function choosePlannedNumber({ deck, calledSet, players, forcedPlayer, target, plan, random }) {
  const cards = forcedPlayer.cards || [];
  const planNumbers = plan?.numbers instanceof Set ? plan.numbers : new Set(plan?.numbers || []);
  const finish = plan?.finish;

  const candidates = [];
  deck.forEach((number, index) => {
    if (calledSet.has(number)) return;
    const projected = new Set(calledSet);
    projected.add(number);
    const withPlan = new Set([...calledSet, ...planNumbers, number]);
    candidates.push({
      number,
      index,
      projected,
      onForcedCard: cards.some((card) => cardHasNumber(card, number)),
      forcedBingo: cardHasBingo(cards, projected),
      opponentWins: opponentCompletions(players, forcedPlayer, calledSet, withPlan),
    });
  });
  if (!candidates.length) return null;

  if (cardHasBingo(cards, calledSet)) {
    // The forced win is already complete; the round is only waiting for the
    // claim. Avoid both their card and every real opponent's winning call.
    const safe = candidates.filter((c) => c.opponentWins === 0);
    return [...safe].sort(rankNatural)[0]?.number ?? null;
  }

  const remaining = [...planNumbers].filter((number) => !calledSet.has(number));
  if (!remaining.length) return null;

  // Keep the forced card on the committed finish. A filler that completes one
  // of its other lines would stack a third or fourth pattern on top of the
  // planned two and make the win look unusual.
  const planCard = cards[plan?.cardIndex ?? 0];
  const planPatterns = planCard
    ? new Set(completedPatterns(planCard, new Set([...calledSet, ...planNumbers])))
    : null;
  const staysOnPlan = (candidate) =>
    !planCard ||
    !planPatterns ||
    completedPatterns(planCard, candidate.projected).every((pattern) =>
      planPatterns.has(pattern),
    );

  const byNumber = new Map(candidates.map((c) => [c.number, c]));
  const safeFillers = candidates.filter(
    (c) =>
      !planNumbers.has(c.number) &&
      !c.forcedBingo &&
      c.opponentWins === 0 &&
      staysOnPlan(c),
  );
  const callsLeft = Math.max(1, target - calledSet.size); // includes this call

  // Only the last planned number is still needed: hold it for the target call.
  if (remaining.length === 1) {
    const last = byNumber.get(remaining[0]);
    if (!last) {
      // The finishing number has somehow left the deck; finish on the safest
      // safe call and let the fallback draw keep the round alive.
      return safeFillers.length ? [...safeFillers].sort(rankNatural)[0].number : null;
    }
    if (callsLeft > 1 && safeFillers.length) {
      return [...safeFillers].sort(rankNatural)[0].number;
    }
    if (last.opponentWins === 0) return last.number;
    if (safeFillers.length) return [...safeFillers].sort(rankNatural)[0].number;
    // A committed plan can never reach this point; prefer the least harmful
    // call over stalling the round.
    return [...candidates].sort(rankNatural)[0].number;
  }

  // Spread the planned numbers over the calls before the target, then fill any
  // remaining time with ordinary safe calls.
  const others = remaining.filter((number) => number !== finish);
  const safePlan = others
    .map((number) => byNumber.get(number))
    .filter((candidate) => candidate && candidate.opponentWins === 0);
  const slots = Math.max(1, callsLeft - 1);
  const needPlan = others.length >= slots || random() < others.length / slots;

  if (needPlan && safePlan.length) {
    // Prefer a planned number that does not finish the forced card early.
    const paced = safePlan.filter((candidate) => !candidate.forcedBingo);
    return [...(paced.length ? paced : safePlan)].sort(rankNatural)[0].number;
  }
  if (safeFillers.length) return [...safeFillers].sort(rankNatural)[0].number;
  if (safePlan.length) return [...safePlan].sort(rankNatural)[0].number;

  // The plan numbers are safe by construction, so this is a defensive last
  // resort only reached if the deck is corrupted mid-round.
  return [...candidates].sort(rankNatural)[0]?.number ?? null;
}

/**
 * Chooses the next number when a forced winner is active.
 *
 * Without a plan (`targetCalled` 0) it keeps the original behaviour: only
 * numbers printed on the forced player's card are considered. With a plan the
 * engine draws around a committed two-pattern finish (see createForcedPlan);
 * when no plan is supplied one is built from the current table.
 *
 * Returns null when there is no forced player or no suitable number, allowing
 * the caller to fall back to the normal shuffled deck.
 */
export function chooseForcedNumber({
  deck,
  called,
  players,
  forcedPlayer,
  targetCalled = 0,
  plan = null,
  random = Math.random,
}) {
  if (!forcedPlayer || !Array.isArray(deck) || deck.length === 0) return null;

  const calledSet = called instanceof Set ? called : new Set(called || []);
  const target = Math.max(0, Math.floor(Number(targetCalled) || 0));
  if (target > 0) {
    const activePlan =
      plan || createForcedPlan({ players, forcedPlayer, called: calledSet, random });
    if (activePlan) {
      const number = choosePlannedNumber({
        deck,
        calledSet,
        players,
        forcedPlayer,
        target,
        plan: activePlan,
        random,
      });
      if (number != null) return number;
    }
  }

  const candidates = [];
  deck.forEach((number, index) => {
    if (calledSet.has(number)) return;

    const projected = new Set(calledSet);
    projected.add(number);
    const onForcedCard = (forcedPlayer.cards || []).some((card) =>
      cardHasNumber(card, number),
    );
    const score = advanceScore(forcedPlayer.cards, calledSet, number);
    candidates.push({
      number,
      index,
      onForcedCard,
      forcedBingo: cardHasBingo(forcedPlayer.cards, projected),
      opponentWins: opponentCompletions(players, forcedPlayer, calledSet, projected),
      ...score,
    });
  });

  if (!candidates.length) return null;

  const pool = candidates.filter((candidate) => candidate.onForcedCard);
  if (!pool.length) return null;
  pool.sort(rankTowardWin);
  return pool[0].number;
}
