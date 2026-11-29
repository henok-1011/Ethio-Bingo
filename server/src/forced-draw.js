import { cardHasBingo, completedPatterns } from './bingo.js';
import { cardHasNumber } from './marking.js';

/**
 * The game counts rows, the two diagonals and the four corners as patterns.
 * These are also the lines used to score how close the forced player is to
 * completing another pattern.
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
 * Counts other real players who would reach two completed patterns with this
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
 * patterns, so that combination is never planned.
 */
const TWO_PATTERN_PLANS = ROWS.flatMap((row) =>
  [MAIN_DIAGONAL, UPWARD_DIAGONAL, FOUR_CORNERS].map((second) => [...row, ...second]),
);

function maxPatterns(cards, calledSet) {
  let best = 0;
  for (const card of cards || []) {
    best = Math.max(best, completedPatterns(card, calledSet).length);
  }
  return best;
}

/**
 * The best two-pattern plan for the forced player: first one that no real
 * opponent can block, then the one that finishes at exactly two patterns, then
 * the one with the fewest numbers left. Recomputed every draw, so it adapts
 * when ordinary calls complete part of another plan.
 */
function bestPlanMissing(cards, calledSet, riskByNumber = new Map()) {
  let best = null;
  for (const card of cards || []) {
    for (const cells of TWO_PATTERN_PLANS) {
      const missing = new Set();
      for (const [col, row] of cells) {
        const number = card?.[col]?.[row];
        if (number && !calledSet.has(number)) missing.add(number);
      }
      // Prefer plans that finish at exactly two patterns. A row that also
      // completes the second diagonal would finish with three or four.
      const finished = new Set([...calledSet, ...missing]);
      const extra = completedPatterns(card, finished).length > 2 ? 1 : 0;
      // A missing number that completes a real opponent now can never be
      // called safely later, so prefer a plan that is still completable.
      // `riskByNumber` comes from the same candidate scan used for the draw.
      let unsafe = 0;
      for (const number of missing) {
        if ((riskByNumber.get(number) || 0) > 0) unsafe += 1;
      }
      if (
        !best ||
        unsafe < best.unsafe ||
        (unsafe === best.unsafe &&
          (extra < best.extra || (extra === best.extra && missing.size < best.size)))
      ) {
        best = { unsafe, extra, size: missing.size, missing };
      }
    }
  }
  return best?.missing || new Set();
}

/** Lowest opponent risk first, then the deck's own shuffled (pop) order. */
function rankNatural(a, b) {
  return a.opponentWins - b.opponentWins || b.index - a.index;
}

/**
 * Opponent safety is a hard filter, not a tiebreaker. A call that completes a
 * real player's second pattern is only used when no safe number remains.
 * Groups are in preference order, but a safe number in a later group beats a
 * risky number in an earlier one, so pacing never costs someone a bingo.
 */
function pickSafest(groups) {
  for (const group of groups) {
    const safe = group.filter((c) => c.opponentWins === 0);
    if (safe.length) return [...safe].sort(rankNatural)[0].number;
  }
  for (const group of groups) {
    if (group.length) return [...group].sort(rankNatural)[0].number;
  }
  return null;
}

/**
 * Planned forced win that looks like a normal round:
 * - the numbers the forced card still needs for exactly two patterns are
 *   spread randomly across the round, with the last one reserved for the
 *   target call;
 * - every other call is an ordinary shuffled draw that never gives the forced
 *   player bingo early;
 * - no call may complete a second pattern for a real opponent. A blocked plan
 *   number is skipped, and the forced card advances on another safe number;
 * - once the forced player has bingo, calls avoid their card so a slow claim
 *   does not pile up extra lines.
 */
function choosePlannedNumber({ deck, calledSet, players, forcedPlayer, target, random }) {
  const cards = forcedPlayer.cards || [];
  const drawNumber = calledSet.size;
  const candidates = [];
  deck.forEach((number, index) => {
    if (calledSet.has(number)) return;
    const projected = new Set(calledSet);
    projected.add(number);
    candidates.push({
      number,
      index,
      projected,
      onForcedCard: cards.some((card) => cardHasNumber(card, number)),
      forcedBingo: cardHasBingo(cards, projected),
      opponentWins: opponentCompletions(players, forcedPlayer, calledSet, projected),
    });
  });
  if (!candidates.length) return null;

  if (cardHasBingo(cards, calledSet)) {
    // The forced win is already complete; the round is only waiting for the
    // claim. Avoid both their card and every real opponent's winning call.
    return pickSafest([
      candidates.filter((c) => !c.onForcedCard && !c.forcedBingo),
      candidates.filter((c) => !c.onForcedCard),
      candidates.filter((c) => !c.forcedBingo),
      candidates,
    ]);
  }

  const riskByNumber = new Map(candidates.map((c) => [c.number, c.opponentWins]));
  const remaining = bestPlanMissing(cards, calledSet, riskByNumber);
  const callsLeft = Math.max(1, target - drawNumber); // includes this call
  // Ordinary calls: keep the forced card's plan numbers for later, never finish
  // the forced player early, and above all never complete a real player.
  const filler = () =>
    pickSafest([
      candidates.filter((c) => !c.forcedBingo && !remaining.has(c.number)),
      candidates.filter((c) => !c.forcedBingo),
      candidates.filter((c) => !remaining.has(c.number)),
      candidates,
    ]);
  // When the planned finish is blocked, keep the forced card moving on safe
  // numbers instead of waiting on the same line. A new second pattern can then
  // provide a finishing number that does not hand an opponent a bingo.
  const advanceSafely = () => {
    const safeOnCard = candidates.filter(
      (c) => c.onForcedCard && !c.forcedBingo && c.opponentWins === 0,
    );
    if (!safeOnCard.length) return null;
    const scored = safeOnCard
      .map((c) => ({ ...c, ...advanceScore(cards, calledSet, c.number) }))
      .sort(
        (a, b) =>
          b.patterns - a.patterns ||
          b.near - a.near ||
          b.progress - a.progress ||
          b.index - a.index,
      );
    return scored[0].number;
  };

  if (remaining.size <= 1) {
    if (callsLeft > 1) return filler();
    // Target call: finish with as few patterns as possible (normally exactly
    // two). If finishing now would also hand a real player bingo, wait a call.
    const finishers = candidates
      .filter((c) => c.forcedBingo)
      .map((c) => ({ ...c, patterns: maxPatterns(cards, c.projected) }))
      .sort((a, b) => a.opponentWins - b.opponentWins || a.patterns - b.patterns || b.index - a.index);
    const clean = finishers.find((c) => c.opponentWins === 0 && c.patterns === 2);
    if (clean) return clean.number;
    // Rather than finish with three or four lines (or hand a real player
    // bingo), wait for a safe finish. Only take the least-bad finisher once no
    // safe call of any kind is left.
    const safe = finishers.find((c) => c.opponentWins === 0);
    const safeCalls = candidates.filter((c) => c.opponentWins === 0);
    if (drawNumber - target >= 10 && (safe || safeCalls.length === 0)) {
      const finish = safe || finishers[0];
      if (finish) return finish.number;
    }
    return advanceSafely() ?? filler() ?? safe?.number ?? finishers[0]?.number;
  }

  // Spread the remaining plan numbers (except the last) over the calls before
  // the target, so the forced card fills at a natural pace. A plan number is
  // only used while it is safe; otherwise the filler protects opponents and
  // the plan is recomputed on the next draw.
  const spread = remaining.size - 1;
  const slots = Math.max(1, callsLeft - 1);
  const needPlan = spread >= slots || random() < spread / slots;
  if (needPlan) {
    const safePlan = candidates.filter(
      (c) => remaining.has(c.number) && !c.forcedBingo && c.opponentWins === 0,
    );
    if (safePlan.length) return [...safePlan].sort(rankNatural)[0].number;
  }
  return filler();
}

/**
 * Chooses the next number when a forced winner is active.
 *
 * Without a plan (`targetCalled` 0) it keeps the original behaviour: only
 * numbers printed on the forced player's card are considered. With a plan the
 * engine builds a normal-looking two-pattern win that lands on the target call
 * (see choosePlannedNumber).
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
  random = Math.random,
}) {
  if (!forcedPlayer || !Array.isArray(deck) || deck.length === 0) return null;

  const calledSet = called instanceof Set ? called : new Set(called || []);
  const target = Math.max(0, Math.floor(Number(targetCalled) || 0));
  if (target > 0) {
    return choosePlannedNumber({ deck, calledSet, players, forcedPlayer, target, random });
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
