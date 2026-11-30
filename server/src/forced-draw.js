import { cardHasNumber } from './marking.js';

/**
 * The game counts rows, the two diagonals and the four corners as patterns.
 * Columns are never winning patterns.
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

/**
 * The lines that can ever be highlighted on a card. Pattern types are coarser
 * than this (`horizontal` covers all five rows), so plans are tracked by exact
 * line instead. That keeps the announced win to exactly the two lines it ended
 * on, even if another row would also have completed.
 */
const PLAN_LINES = [
  ...ROWS.map((cells, row) => ({ id: `row:${row}`, cells })),
  { id: 'main', cells: MAIN_DIAGONAL },
  { id: 'up', cells: UPWARD_DIAGONAL },
  { id: 'corners', cells: FOUR_CORNERS },
];

/**
 * Every way a card can reach exactly two patterns: one horizontal row plus a
 * diagonal or the four corners. Both diagonals together count as three
 * patterns, so that combination is never used.
 */
const TWO_PATTERN_PLANS = ROWS.flatMap((cells, row) =>
  [
    { id: 'main', cells: MAIN_DIAGONAL },
    { id: 'up', cells: UPWARD_DIAGONAL },
    { id: 'corners', cells: FOUR_CORNERS },
  ].map((second) => ({
    ids: new Set([`row:${row}`, second.id]),
    cells: [...cells, ...second.cells],
  })),
);

/** Calls made before the win: first block, random block, last random, final. */
const FIRST_WINNER_CALLS = 5;
const RANDOM_CALLS = 4;

function lineNumbers(card, cells) {
  const numbers = new Set();
  for (const [col, row] of cells) {
    const number = card?.[col]?.[row];
    if (number) numbers.add(number);
  }
  return numbers;
}

/** Exact highlighted lines (rows, both diagonals, four corners) on a card. */
function completedLineIds(card, called) {
  const ids = new Set();
  for (const { id, cells } of PLAN_LINES) {
    const complete = cells.every(([col, row]) => {
      const number = card?.[col]?.[row];
      return number === 0 || called.has(number);
    });
    if (complete) ids.add(id);
  }
  return ids;
}

/**
 * Precomputes each line's printed numbers and which lines a number belongs to,
 * so a whole sequence can be replayed in one pass instead of re-reading every
 * card at every call.
 */
function buildLineState(card) {
  const lines = PLAN_LINES.map(({ id, cells }) => ({
    id,
    numbers: lineNumbers(card, cells),
  })).filter((line) => line.numbers.size > 0);
  const affected = new Map();
  lines.forEach((line, index) => {
    for (const number of line.numbers) {
      if (!affected.has(number)) affected.set(number, []);
      affected.get(number).push(index);
    }
  });
  return { lines, affected };
}

function shuffle(values, random) {
  const copy = [...values];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function sampleFour(pool, random) {
  if (pool.length < RANDOM_CALLS) return null;
  const copy = [...pool];
  for (let i = 0; i < RANDOM_CALLS; i += 1) {
    const j = i + Math.floor(random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, RANDOM_CALLS);
}

/**
 * Picks the number that completes the second planned line on the last call.
 * Removing it must leave the card on at most one completed line, so the win
 * cannot appear earlier than this sequence says.
 */
function pickFinalNumber({ card, called, missing, ids, random }) {
  for (const final of shuffle(missing, random)) {
    const before = new Set(called);
    for (const number of missing) if (number !== final) before.add(number);

    const beforeLines = completedLineIds(card, before);
    if (beforeLines.size > 1) continue;

    const after = new Set(before);
    after.add(final);
    const afterLines = completedLineIds(card, after);
    if (afterLines.size !== 2) continue;
    if ([...afterLines].some((id) => !ids.has(id))) continue;
    return final;
  }
  return null;
}

/**
 * Splits the winner's numbers into the first five calls and the rest before the
 * final number. Tries to keep the card off every completed line during the
 * first five calls and puts the first completed line at the end of the middle
 * block, so the finish reads like a normal late run rather than an early line.
 */
function orderMissingNumbers({ card, called, missing, final, random }) {
  const others = missing.filter((number) => number !== final);
  if (!others.length) return { first: [], middle: [] };

  const firstCount = Math.min(FIRST_WINNER_CALLS, others.length);
  let best = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const ordered = shuffle(others, random);
    const first = ordered.slice(0, firstCount);
    const middle = ordered.slice(firstCount);

    const firstLines = completedLineIds(card, new Set([...called, ...first]));
    if (firstLines.size > 1) continue;

    const beforeFinal = new Set([...called, ...first, ...middle]);
    const beforeFinalLines = completedLineIds(card, beforeFinal);
    if (beforeFinalLines.size > 1) continue;

    const score =
      (firstLines.size === 0 ? 0 : 10) + (beforeFinalLines.size === 1 ? 0 : 2);
    if (!best || score < best.score) best = { first, middle, score };
    if (score === 0) break;
  }

  return best ? { first: best.first, middle: best.middle } : null;
}

function planOptionsFor(card) {
  const options = [];
  const seen = new Set();
  for (const plan of TWO_PATTERN_PLANS) {
    const numbers = lineNumbers(card, plan.cells);
    const key = [...numbers].sort((a, b) => a - b).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ ids: plan.ids, numbers });
  }
  return options;
}

function fillerPool({ deck, called, forcedCards }) {
  const numbers =
    Array.isArray(deck) && deck.length
      ? deck
      : Array.from({ length: 75 }, (_, index) => index + 1);
  return numbers.filter(
    (number) =>
      !called.has(number) &&
      !forcedCards.some((card) => cardHasNumber(card, number)),
  );
}

/**
 * Replays the sequence against the forced player's cards.
 *
 * The win must happen on the last call: no card may hold a second completed
 * line before then, and no card may ever hold more than two. The announced card
 * must end on exactly the two planned lines, never a third or fourth.
 */
function forcedCardsStayOnPlan({ cards, called, sequence, planIndex, planIds }) {
  const states = cards.map((card) => buildLineState(card));
  const remaining = states.map((state) =>
    state.lines.map((line) => {
      let left = 0;
      for (const number of line.numbers) if (!called.has(number)) left += 1;
      return left;
    }),
  );
  const done = remaining.map((counts) => counts.map((count) => count === 0));
  const total = (cardIndex) => done[cardIndex].filter(Boolean).length;

  // A card that already holds two lines would have ended the round before the
  // plan was committed.
  if (cards.some((_, index) => total(index) >= 2)) return false;

  for (let step = 0; step < sequence.length; step += 1) {
    const number = sequence[step];
    for (let cardIndex = 0; cardIndex < states.length; cardIndex += 1) {
      const affected = states[cardIndex].affected.get(number) || [];
      for (const lineIndex of affected) {
        if (done[cardIndex][lineIndex]) continue;
        remaining[cardIndex][lineIndex] -= 1;
        if (remaining[cardIndex][lineIndex] === 0) done[cardIndex][lineIndex] = true;
      }
    }

    const last = step === sequence.length - 1;
    for (let cardIndex = 0; cardIndex < states.length; cardIndex += 1) {
      const count = total(cardIndex);
      if (count > 2) return false;
      if (!last && count >= 2) return false;
    }
  }

  if (total(planIndex) !== 2) return false;
  const plannedLines = new Set(
    states[planIndex].lines
      .filter((_, index) => done[planIndex][index])
      .map((line) => line.id),
  );
  if (plannedLines.size !== 2) return false;
  return [...plannedLines].every((id) => planIds.has(id));
}

/**
 * Replays the sequence against real opponents.
 *
 * `allowOneLine: false` rejects any completed opponent line at any point.
 * `allowOneLine: true` is the hard rule: an opponent may never hold two lines
 * (a winning pattern). Both modes use the complete planned sequence, including
 * every filler call, so two separately-safe fillers can never combine into a
 * second pattern later.
 */
function opponentsStaySafe({ states, called, sequence, allowOneLine }) {
  const remaining = states.map((state) =>
    state.lines.map((line) => {
      let left = 0;
      for (const number of line.numbers) if (!called.has(number)) left += 1;
      return left;
    }),
  );
  const done = remaining.map((counts) => counts.map((count) => count === 0));
  const total = (index) => done[index].filter(Boolean).length;

  if (states.some((_, index) => total(index) >= 2)) return false;
  if (!allowOneLine && states.some((_, index) => total(index) > 0)) return false;

  for (const number of sequence) {
    for (let index = 0; index < states.length; index += 1) {
      const affected = states[index].affected.get(number) || [];
      for (const lineIndex of affected) {
        if (done[index][lineIndex]) continue;
        remaining[index][lineIndex] -= 1;
        if (remaining[index][lineIndex] === 0) done[index][lineIndex] = true;
      }
      if (total(index) > (allowOneLine ? 1 : 0)) return false;
    }
  }
  return true;
}

function opponentCards(players, forcedPlayer) {
  const cards = [];
  for (const player of players || []) {
    if (!player || player.isBot || player.id === forcedPlayer.id) continue;
    for (const card of player.cards || []) cards.push(card);
  }
  return cards;
}

/**
 * Builds the complete call sequence for a forced win.
 *
 * The sequence follows the requested rhythm: five of the winner's numbers,
 * three random calls, the rest of the winning numbers, one random call, then
 * the final winning number. Two-pattern plans need seven to nine printed
 * numbers, so the whole round finishes in 11-13 calls.
 *
 * Every number is validated as one sequence, from the first call to the last:
 * no real opponent ever completes a line (the strict pass) and never completes
 * a second line (the guaranteed fallback). Returns null when no safe sequence
 * exists; the engine then holds the draw instead of risking somebody else's
 * bingo.
 */
export function createForcedPlan({
  players,
  forcedPlayer,
  called = new Set(),
  deck = null,
  random = Math.random,
}) {
  const calledSet = called instanceof Set ? called : new Set(called || []);
  if (!forcedPlayer || !Array.isArray(forcedPlayer.cards) || !forcedPlayer.cards.length) {
    return null;
  }

  const opponents = opponentCards(players, forcedPlayer);
  // If somebody already holds two lines there is no forced finish to protect.
  if (opponents.some((card) => completedLineIds(card, calledSet).size >= 2)) return null;
  const opponentStates = opponents.map((card) => buildLineState(card));
  const forcedCards = forcedPlayer.cards;
  const pool = fillerPool({ deck, called: calledSet, forcedCards });
  if (pool.length < RANDOM_CALLS) return null;

  const candidates = [];
  const seen = new Set();

  forcedCards.forEach((card, cardIndex) => {
    for (const option of planOptionsFor(card)) {
      const key = `${cardIndex}:${[...option.numbers].sort((a, b) => a - b).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const endLines = completedLineIds(card, new Set([...calledSet, ...option.numbers]));
      if (endLines.size !== 2) continue;
      if ([...endLines].some((id) => !option.ids.has(id))) continue;

      const missing = [...option.numbers].filter((number) => !calledSet.has(number));
      if (!missing.length) continue;

      const final = pickFinalNumber({
        card,
        called: calledSet,
        missing,
        ids: option.ids,
        random,
      });
      if (final == null) continue;

      const order = orderMissingNumbers({
        card,
        called: calledSet,
        missing,
        final,
        random,
      });
      if (!order) continue;

      candidates.push({
        cardIndex,
        ids: option.ids,
        numbers: option.numbers,
        missing,
        final,
        first: order.first,
        middle: order.middle,
        order: random(),
      });
    }
  });

  // Prefer the fullest two-pattern plan (nine printed numbers, i.e. ten
  // cells with the free space). It marks the winner's card like a real win;
  // shorter plans are only used when the extra lines would touch an opponent.
  candidates.sort(
    (a, b) =>
      b.numbers.size - a.numbers.size ||
      a.missing.length - b.missing.length ||
      a.order - b.order,
  );

  for (const allowOneLine of [false, true]) {
    for (const candidate of candidates) {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const randoms = sampleFour(pool, random);
        if (!randoms) break;
        const sequence = [
          ...candidate.first,
          randoms[0],
          randoms[1],
          randoms[2],
          ...candidate.middle,
          randoms[3],
          candidate.final,
        ];
        if (new Set(sequence).size !== sequence.length) continue;
        if (sequence.some((number) => calledSet.has(number))) continue;

        if (
          !forcedCardsStayOnPlan({
            cards: forcedCards,
            called: calledSet,
            sequence,
            planIndex: candidate.cardIndex,
            planIds: candidate.ids,
          })
        ) {
          continue;
        }
        if (
          !opponentsStaySafe({
            states: opponentStates,
            called: calledSet,
            sequence,
            allowOneLine,
          })
        ) {
          continue;
        }

        return {
          cardIndex: candidate.cardIndex,
          ids: candidate.ids,
          numbers: [...candidate.numbers],
          sequence,
          finish: candidate.final,
          startCalled: calledSet.size,
          allowOneLine,
        };
      }
    }
  }

  return null;
}

/**
 * Plays the committed sequence. Returns null once the sequence is finished or
 * when the next number is no longer available, so the caller can hold the draw
 * instead of falling back to a blind deck pop during a forced round.
 */
export function chooseForcedNumber({ deck, called, forcedPlayer, plan = null } = {}) {
  if (!forcedPlayer || !Array.isArray(deck) || !deck.length) return null;
  if (!plan || !Array.isArray(plan.sequence)) return null;

  const calledSet = called instanceof Set ? called : new Set(called || []);
  const index = calledSet.size - (Number(plan.startCalled) || 0);
  const number = plan.sequence[index];
  if (!Number.isFinite(number)) return null;
  if (calledSet.has(number) || !deck.includes(number)) return null;
  return number;
}
