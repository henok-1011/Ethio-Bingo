import { COLUMN_RANGES, generateCard } from './bingo.js';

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
const ROW_LINES = ROWS.map((cells, row) => ({ id: `row:${row}`, cells }));
const SECOND_LINES = [
  { id: 'main', cells: MAIN_DIAGONAL },
  { id: 'up', cells: UPWARD_DIAGONAL },
  { id: 'corners', cells: FOUR_CORNERS },
];

/**
 * The lines that can ever be highlighted on a card. Pattern types are coarser
 * than this (`horizontal` covers all five rows), so plans are tracked by exact
 * line instead. That keeps the announced win to exactly the two patterns it
 * ended on, even if another row would also have completed.
 */
const PLAN_LINES = [
  ...ROW_LINES,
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
  SECOND_LINES.map((second) => ({
    ids: new Set([`row:${row}`, second.id]),
    cells: [...cells, ...second.cells],
    row,
    secondId: second.id,
  })),
);

/** Calls made before the win, used to order the winner's own numbers. */
const FIRST_WINNER_CALLS = 5;

/** Hard ceiling for a mid-round finish, which only calls the winner's numbers. */
const MAX_FAST_CALLS = 10;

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

function sameIds(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  return [...left].every((id) => right.has(id));
}

/**
 * Pattern labels exactly as the game counts them. The game suppresses the
 * corner pattern whenever a diagonal is complete, so mirror that here. All
 * completed rows collapse into one `horizontal` pattern.
 */
function patternLabelsFromIds(ids) {
  const main = ids.has('main');
  const up = ids.has('up');
  const labels = [];
  if (main && up) labels.push('diagonal');
  if (up) labels.push('upward');
  if (main) labels.push('downward');
  if (!main && !up && ids.has('corners')) labels.push('fourCorners');
  if (ROWS.some((_, row) => ids.has(`row:${row}`))) labels.push('horizontal');
  return labels;
}

/** The exact lines a two-pattern plan leaves completed. */
function expectedCompletedLineIds(planIds) {
  return new Set(planIds);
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
    if (patternLabelsFromIds(beforeLines).length > 1) continue;

    const after = new Set(before);
    after.add(final);
    const afterLines = completedLineIds(card, after);
    if (!sameIds(afterLines, expectedCompletedLineIds(ids))) continue;
    if (patternLabelsFromIds(afterLines).length !== 2) continue;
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

    const firstPatterns = patternLabelsFromIds(
      completedLineIds(card, new Set([...called, ...first])),
    ).length;
    if (firstPatterns > 1) continue;

    const beforeFinal = new Set([...called, ...first, ...middle]);
    const beforeFinalPatterns = patternLabelsFromIds(
      completedLineIds(card, beforeFinal),
    ).length;
    if (beforeFinalPatterns > 1) continue;

    const score =
      (firstPatterns === 0 ? 0 : 10) + (beforeFinalPatterns === 1 ? 0 : 2);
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
  const completedIds = (cardIndex) => {
    const ids = new Set();
    states[cardIndex].lines.forEach((line, index) => {
      if (done[cardIndex][index]) ids.add(line.id);
    });
    return ids;
  };
  const patternCount = (cardIndex) =>
    patternLabelsFromIds(completedIds(cardIndex)).length;

  // A card that already holds two patterns would have ended the round before
  // the plan was committed.
  if (cards.some((_, index) => patternCount(index) >= 2)) return false;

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
      const count = patternCount(cardIndex);
      if (count > 2) return false;
      if (!last && count >= 2) return false;
    }
  }

  const finalIds = completedIds(planIndex);
  if (!sameIds(finalIds, expectedCompletedLineIds(planIds))) return false;
  return patternLabelsFromIds(finalIds).length === 2;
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
 * Builds the fast call sequence for an override that starts after the cards are
 * already dealt in a running round. Pre-planned rounds use `buildNaturalPlan`
 * below, which plays a normal-length game instead.
 *
 * The chosen player's card is read first: every two-pattern plan on it is
 * scored by how many of its numbers are still uncalled, and the cheapest plan
 * wins. The sequence is made of nothing but those numbers, so the round ends in
 * at most MAX_FAST_CALLS calls (usually seven or eight) and every call lands on
 * the winner's card.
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
  // Numbers that are no longer in the deck can never be called, so a plan that
  // still needs one is unusable.
  const available =
    Array.isArray(deck) && deck.length ? new Set(deck) : null;

  const candidates = [];
  const seen = new Set();

  forcedCards.forEach((card, cardIndex) => {
    for (const option of planOptionsFor(card)) {
      const key = `${cardIndex}:${[...option.numbers].sort((a, b) => a - b).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const endLines = completedLineIds(card, new Set([...calledSet, ...option.numbers]));
      if (!sameIds(endLines, expectedCompletedLineIds(option.ids))) continue;
      if (patternLabelsFromIds(endLines).length !== 2) continue;

      if (
        available &&
        [...option.numbers].some(
          (number) => !calledSet.has(number) && !available.has(number),
        )
      ) {
        continue;
      }

      const missing = [...option.numbers].filter((number) => !calledSet.has(number));
      if (!missing.length || missing.length > MAX_FAST_CALLS) continue;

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

  // Fastest win first: the plan with the fewest uncalled numbers needs the
  // fewest calls. Ties keep the fuller pattern, so the finished card still
  // looks like a real two-pattern win rather than a bare shortcut.
  candidates.sort(
    (a, b) =>
      a.missing.length - b.missing.length ||
      b.numbers.size - a.numbers.size ||
      a.order - b.order,
  );

  for (const allowOneLine of [false, true]) {
    for (const candidate of candidates) {
      const sequence = [
        ...candidate.first,
        ...candidate.middle,
        candidate.final,
      ];
      if (sequence.length > MAX_FAST_CALLS) continue;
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

/**
 * A normal-looking forced round pre-builds a 50-number call set and every card
 * before the table fills. Opponent cards are generated with no completed line
 * anywhere in that call set, so no real player can ever reach the two patterns
 * needed to win. The selected winner owns one card built to finish on exactly
 * two patterns at the last call of a normal-length sequence: one row paired
 * with either diagonal or the four corners.
 *
 * This is the long-round path. `createForcedPlan` above remains the fast
 * fallback for an override applied to a round whose cards are already dealt:
 * it calls only the chosen card's winning numbers and finishes in ten calls or
 * fewer.
 */
const NATURAL_CALL_SET_SIZE = 50;
// After 50 calls a normal card has about 50 * (24 / 75) = 16 marked cells. The
// winner's two lines account for 7-9 cells; the rest are optional called cells
// placed outside those lines, so the finished card does not look overmarked.
const NATURAL_MARKED_CELLS = 16;
// Capping a column at eleven called numbers leaves at least four numbers in
// that column out of the call set, which is enough for the winner's blockers.
const NATURAL_COLUMN_CAP = 11;

function pickColumnNumbers(col, count, used, random) {
  const [lo, hi] = COLUMN_RANGES[col];
  const pool = [];
  for (let number = lo; number <= hi; number += 1) {
    if (!used.has(number)) pool.push(number);
  }
  const picked = shuffle(pool, random).slice(0, count);
  for (const number of picked) used.add(number);
  return picked;
}

/**
 * Builds one winner card and the 50-number call set it needs. The row and the
 * second pattern are all inside the call set; every other line contains at
 * least one blocker number that is never called.
 */
function buildWinnerCard(random) {
  const plan =
    TWO_PATTERN_PLANS[Math.floor(random() * TWO_PATTERN_PLANS.length)] ||
    TWO_PATTERN_PLANS[0];
  const second = SECOND_LINES.find((line) => line.id === plan.secondId);
  const card = Array.from({ length: 5 }, () => Array(5).fill(null));
  card[2][2] = 0;
  const used = Array.from({ length: 5 }, () => new Set());
  const take = (col) => {
    const [number] = pickColumnNumbers(col, 1, used[col], random);
    if (!number) throw new Error('forced winner card ran out of numbers');
    return number;
  };

  const rowNumbers = [];
  for (const [col, row] of ROWS[plan.row]) {
    if (col === 2 && row === 2) continue;
    const number = take(col);
    card[col][row] = number;
    rowNumbers.push(number);
  }

  const secondNumbers = [];
  for (const [col, row] of second.cells) {
    if (col === 2 && row === 2) continue;
    if (card[col][row] != null) {
      // The row and the second line can share a cell (a diagonal crosses the
      // row once, and the corners sit on the top and bottom rows).
      secondNumbers.push(card[col][row]);
      continue;
    }
    const number = take(col);
    card[col][row] = number;
    secondNumbers.push(number);
  }

  const targetKeys = new Set();
  for (const [col, row] of [...ROWS[plan.row], ...second.cells]) {
    targetKeys.add(`${col}-${row}`);
  }

  // One blocker per remaining line. A blocker is never called, so it prevents
  // that line from ever completing. The four-corner line is blocked too: a
  // diagonal only passes through two of the four corners.
  const targetLineIds = new Set(plan.ids);
  const blockers = new Set();
  for (const line of PLAN_LINES) {
    if (targetLineIds.has(line.id)) continue;
    if (line.cells.some(([col, row]) => blockers.has(`${col}-${row}`))) continue;
    const choices = line.cells.filter(([col, row]) => {
      if (col === 2 && row === 2) return false;
      const key = `${col}-${row}`;
      return !targetKeys.has(key) && !blockers.has(key);
    });
    if (!choices.length) throw new Error(`unable to block ${line.id}`);
    const [col, row] = choices[Math.floor(random() * choices.length)];
    blockers.add(`${col}-${row}`);
  }

  const free = [];
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      const key = `${col}-${row}`;
      if (col === 2 && row === 2) continue;
      if (targetKeys.has(key) || blockers.has(key)) continue;
      free.push([col, row]);
    }
  }

  const targetNumberCount = new Set([...rowNumbers, ...secondNumbers]).size;
  const optionalCount = NATURAL_MARKED_CELLS - targetNumberCount;
  const optionalCells = shuffle(free, random).slice(0, optionalCount);
  if (optionalCells.length !== optionalCount) {
    throw new Error('forced winner card has too few optional cells');
  }

  const optionalNumbers = [];
  for (const [col, row] of optionalCells) {
    const number = take(col);
    card[col][row] = number;
    optionalNumbers.push(number);
  }

  const calledNumbers = new Set([
    ...rowNumbers,
    ...secondNumbers,
    ...optionalNumbers,
  ]);
  const current = Array.from({ length: 5 }, (_, col) =>
    [...used[col]].filter((number) => calledNumbers.has(number)).length,
  );
  const add = [0, 0, 0, 0, 0];
  let remaining = NATURAL_CALL_SET_SIZE - calledNumbers.size;
  while (remaining > 0) {
    const choices = [];
    for (let col = 0; col < 5; col += 1) {
      if (current[col] + add[col] < NATURAL_COLUMN_CAP) choices.push(col);
    }
    if (!choices.length) throw new Error('unable to fill the forced call set');
    const col = choices[Math.floor(random() * choices.length)];
    add[col] += 1;
    remaining -= 1;
  }
  for (let col = 0; col < 5; col += 1) {
    for (const number of pickColumnNumbers(col, add[col], used[col], random)) {
      calledNumbers.add(number);
    }
  }
  if (calledNumbers.size !== NATURAL_CALL_SET_SIZE) {
    throw new Error('forced call set has the wrong size');
  }

  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      if (card[col][row] == null) card[col][row] = take(col);
    }
  }

  const completed = completedLineIds(card, calledNumbers);
  if (!sameIds(completed, expectedCompletedLineIds(plan.ids))) {
    throw new Error(
      `forced winner card ended on [${[...completed]}] instead of [${[...expectedCompletedLineIds(plan.ids)]}]`,
    );
  }
  if (patternLabelsFromIds(completed).length !== 2) {
    throw new Error('forced winner card has the wrong pattern count');
  }

  return {
    card,
    callSet: [...calledNumbers],
    targetRow: plan.row,
    targetIds: [...plan.ids],
    secondId: plan.secondId,
    rowNumbers,
    secondNumbers,
    optionalNumbers,
  };
}

/**
 * Builds every non-forced card so it shows no completed line at all inside the
 * prepared call set. Columns stay unique across the pool, matching normal
 * rounds, and the winner card's columns are reserved before the pool starts.
 */
function buildSafePool({ script, slots, seed }) {
  const used = Array.from({ length: 5 }, () => new Set());
  script.card.forEach((column, col) => used[col].add(column.join(',')));
  const callSet = new Set(script.callSet);
  const pool = [];

  for (let slot = 1; slot <= slots; slot += 1) {
    let placed = null;
    for (let attempt = 0; attempt < 20000; attempt += 1) {
      const candidate = generateCard(
        (seed + slot * 7919 + attempt * 104729) >>> 0,
      );
      const columns = candidate.map((column) => column.join(','));
      if (!columns.every((key, col) => !used[col].has(key))) continue;
      if (completedLineIds(candidate, callSet).size !== 0) continue;
      columns.forEach((key, col) => used[col].add(key));
      placed = candidate;
      break;
    }
    if (!placed) throw new Error(`unable to build a safe card for slot ${slot}`);
    pool.push(placed);
  }
  return pool;
}

/**
 * Pre-builds the winner card and the 432-card opponent pool for a forced round.
 * Call this while the round is still waiting, before anybody buys a card.
 */
export function buildForcedScript({ seed = 1, slots = 432, random = Math.random } = {}) {
  const script = buildWinnerCard(random);
  const pool = buildSafePool({ script, slots, seed: seed >>> 0 });
  return { ...script, pool };
}

/** Plausible first-bingo call ranges, measured from normal random rounds. */
function naturalCallRange(cardCount) {
  const count = Number(cardCount);
  if (!Number.isFinite(count) || count <= 2) return [48, 50];
  if (count <= 7) return [40, 50];
  if (count <= 14) return [35, 46];
  if (count <= 25) return [32, 42];
  if (count <= 40) return [30, 39];
  if (count <= 70) return [29, 37];
  if (count <= 120) return [27, 35];
  if (count <= 180) return [26, 33];
  if (count <= 250) return [25, 32];
  if (count <= 350) return [24, 31];
  return [24, 30];
}

export function naturalCallCount(cardCount, random = Math.random) {
  const [lo, hi] = naturalCallRange(cardCount);
  return lo + Math.floor(random() * (hi - lo + 1));
}

/**
 * Builds the long, validated call sequence once the table is locked.
 *
 * `cardCount` decides the number of calls, so the winner lands where a normal
 * round would. The winner's second pattern (diagonal or corners) completes
 * around the middle of the round and the target row completes on the final
 * call. Every other player is replayed against the whole sequence and must stay
 * line-free at every prefix.
 */
export function buildNaturalPlan({
  script,
  players,
  forcedPlayer,
  cardCount,
  random = Math.random,
}) {
  if (!script || !Array.isArray(script.callSet) || !script.card) return null;
  if (!forcedPlayer || !Array.isArray(forcedPlayer.cards)) return null;
  const cardIndex = forcedPlayer.cards.indexOf(script.card);
  if (cardIndex < 0) return null;
  if (!Array.isArray(script.targetIds) || script.targetIds.length !== 2) return null;

  const calls = naturalCallCount(cardCount, random);
  if (calls < 24 || calls > script.callSet.length) return null;

  const ids = new Set(script.targetIds);
  const secondNumbers = [...new Set(script.secondNumbers || [])];
  const targets = [
    ...new Set([...(script.rowNumbers || []), ...secondNumbers]),
  ];
  if (!targets.length || !secondNumbers.length) return null;

  const maxOptional = script.optionalNumbers.length;
  const optionalCount = Math.max(
    0,
    Math.min(maxOptional, Math.round((24 * calls) / 75) - targets.length),
  );
  const optional = shuffle(script.optionalNumbers, random).slice(0, optionalCount);
  const targetsSet = new Set(targets);
  const allOptional = new Set(script.optionalNumbers);
  const fillerPool = script.callSet.filter(
    (number) => !targetsSet.has(number) && !allOptional.has(number),
  );
  const fillerCount = calls - targets.length - optional.length;
  if (fillerCount < 0) return null;
  const fillers = [
    ...optional,
    ...shuffle(fillerPool, random).slice(0, fillerCount),
  ];
  if (fillers.length !== calls - targets.length) return null;

  // The final call must be a row number that is not part of the second line,
  // so the row completes last and the second pattern is already visible.
  const secondSet = new Set(secondNumbers);
  const finalCandidates = (script.rowNumbers || []).filter(
    (number) => !secondSet.has(number),
  );
  if (!finalCandidates.length) return null;
  const final = finalCandidates[Math.floor(random() * finalCandidates.length)];
  const sequence = new Array(calls).fill(null);
  sequence[calls - 1] = final;

  const freeSlots = (maxExclusive) => {
    const slots = [];
    for (let index = 0; index < maxExclusive; index += 1) {
      if (sequence[index] == null) slots.push(index);
    }
    return slots;
  };

  // Put the last number of the second pattern in the middle of the round, so
  // the winner shows one completed pattern for a while before the final call.
  const secondAt = Math.max(
    5,
    Math.min(calls - 3, Math.round(calls * (0.55 + random() * 0.18))),
  );
  const secondFinal =
    secondNumbers[Math.floor(random() * secondNumbers.length)];
  if (sequence[secondAt - 1] != null) return null;
  sequence[secondAt - 1] = secondFinal;

  for (const number of shuffle(
    secondNumbers.filter((value) => value !== secondFinal),
    random,
  )) {
    const slots = freeSlots(secondAt - 1);
    if (!slots.length) return null;
    sequence[slots[Math.floor(random() * slots.length)]] = number;
  }

  // Every row number that is also on the second line was already placed above.
  for (const number of shuffle(
    (script.rowNumbers || []).filter(
      (value) => value !== final && !secondSet.has(value),
    ),
    random,
  )) {
    const slots = freeSlots(calls - 1);
    if (!slots.length) return null;
    sequence[slots[Math.floor(random() * slots.length)]] = number;
  }

  const rest = shuffle(fillers, random);
  let cursor = 0;
  for (let index = 0; index < calls; index += 1) {
    if (sequence[index] == null) sequence[index] = rest[cursor++];
  }
  if (sequence.some((number) => number == null)) return null;
  if (new Set(sequence).size !== calls) return null;

  if (
    !forcedCardsStayOnPlan({
      cards: forcedPlayer.cards,
      called: new Set(),
      sequence,
      planIndex: cardIndex,
      planIds: ids,
    })
  ) {
    return null;
  }

  // Include bots too: a bot needs two patterns to claim, so the safest pool is
  // validated against every card at the table, not only the real players.
  const states = [];
  for (const player of players || []) {
    if (!player || player === forcedPlayer) continue;
    for (const card of player.cards || []) states.push(buildLineState(card));
  }
  if (
    !opponentsStaySafe({
      states,
      called: new Set(),
      sequence,
      allowOneLine: false,
    })
  ) {
    return null;
  }

  return {
    cardIndex,
    ids,
    numbers: targets,
    sequence,
    finish: final,
    startCalled: 0,
    allowOneLine: false,
    natural: true,
  };
}
