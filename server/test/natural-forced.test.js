import test from 'node:test';
import assert from 'node:assert/strict';
import { completedPatterns } from '../src/bingo.js';
import {
  buildForcedScript,
  buildNaturalPlan,
  naturalCallCount,
} from '../src/forced-draw.js';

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
const LINES = [
  ...ROWS.map((cells, row) => ({ id: `row:${row}`, cells })),
  { id: 'main', cells: MAIN_DIAGONAL },
  { id: 'up', cells: UPWARD_DIAGONAL },
  { id: 'corners', cells: FOUR_CORNERS },
];

function lineIds(card, called) {
  return LINES.filter(({ cells }) =>
    cells.every(([col, row]) => {
      const number = card?.[col]?.[row];
      return number === 0 || called.has(number);
    }),
  ).map(({ id }) => id);
}

function lineCount(card, called) {
  return lineIds(card, called).length;
}

function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Makes the first random call pick a specific entry of the 15 two-pattern
// shapes, then falls back to a deterministic seed for the rest of the card.
function randomForShape(index, seed) {
  const base = seededRandom(seed);
  let first = true;
  return () => {
    if (first) {
      first = false;
      return (index + 0.5) / 15;
    }
    return base();
  };
}

function tableFor(script, cardCount) {
  const forced = { id: 1, isBot: false, cards: [script.card] };
  const others = Array.from(
    { length: Math.max(0, cardCount - 1) },
    (_, index) => ({
      id: index + 2,
      isBot: false,
      cards: [script.pool[index]],
    }),
  );
  return { forced, others, players: [forced, ...others] };
}

test('builds a 50-number script with a line-free opponent pool', () => {
  for (const seed of [71001, 71002, 71003]) {
    const script = buildForcedScript({ seed, slots: 432 });
    assert.equal(script.callSet.length, 50, `seed ${seed} call set size`);
    assert.equal(new Set(script.callSet).size, 50, `seed ${seed} call set unique`);
    assert.equal(script.pool.length, 432, `seed ${seed} pool size`);

    const called = new Set(script.callSet);
    for (const card of script.pool) {
      assert.equal(
        lineCount(card, called),
        0,
        `seed ${seed} opponent pool card completed a line`,
      );
    }

    const winnerLines = lineIds(script.card, called).sort();
    assert.deepEqual(winnerLines, [...script.targetIds].sort());
    assert.equal(completedPatterns(script.card, called).length, 2);
    const targetNumbers = new Set([...script.rowNumbers, ...script.secondNumbers]);
    assert.equal(
      script.card.flat().filter((number) => number && called.has(number)).length,
      targetNumbers.size + script.optionalNumbers.length,
    );
  }
});

test('scripted winner can use every row with any second pattern', () => {
  const seen = new Set();
  for (let index = 0; index < 15; index += 1) {
    const seed = 76000 + index;
    const script = buildForcedScript({
      seed,
      slots: 8,
      random: randomForShape(index, seed),
    });
    const expected = [...script.targetIds].sort();
    assert.equal(expected.length, 2, `shape ${index} has two target lines`);
    assert.ok(
      expected.some((id) => /^row:[0-4]$/.test(id)),
      `shape ${index} has a row`,
    );
    assert.ok(
      expected.some((id) => ['main', 'up', 'corners'].includes(id)),
      `shape ${index} has a diagonal or the corners`,
    );

    const called = new Set(script.callSet);
    assert.deepEqual(
      lineIds(script.card, called).sort(),
      expected,
      `shape ${index} ended on the wrong lines`,
    );
    assert.equal(
      completedPatterns(script.card, called).length,
      2,
      `shape ${index} should show two patterns`,
    );
    for (const card of script.pool) {
      assert.equal(lineCount(card, called), 0, `shape ${index} opponent line`);
    }
    seen.add(expected.join('+'));
  }
  assert.equal(seen.size, 15, 'every row + diagonal/corners combination is used');
});

test('keeps every pool column unique and reserves the winner columns', () => {
  const script = buildForcedScript({ seed: 72001, slots: 432 });
  const cards = [script.card, ...script.pool];
  for (let col = 0; col < 5; col += 1) {
    const columns = new Set(cards.map((card) => card[col].join(',')));
    assert.equal(columns.size, cards.length, `column ${col} is not unique`);
  }
});

test('natural plans last a normal number of calls and stay line-free', () => {
  const cardCounts = [1, 5, 10, 20, 30, 50, 80, 150, 300, 432];
  for (const seed of [73001, 73002]) {
    const script = buildForcedScript({ seed, slots: 432 });
    for (const cardCount of cardCounts) {
      const { forced, others, players } = tableFor(script, cardCount);
      const plan = buildNaturalPlan({
        script,
        players,
        forcedPlayer: forced,
        cardCount,
        random: seededRandom(seed + cardCount),
      });
      assert.ok(plan, `seed ${seed} cards ${cardCount} should get a plan`);
      assert.ok(
        plan.sequence.length >= 24 && plan.sequence.length <= 50,
        `seed ${seed} cards ${cardCount} calls ${plan.sequence.length}`,
      );
      assert.equal(
        new Set(plan.sequence).size,
        plan.sequence.length,
        `seed ${seed} cards ${cardCount} repeated a call`,
      );

      const callSet = new Set(script.callSet);
      assert.ok(plan.sequence.every((number) => callSet.has(number)));

      const called = new Set();
      for (let index = 0; index < plan.sequence.length; index += 1) {
        called.add(plan.sequence[index]);
        for (const opponent of others) {
          for (const card of opponent.cards) {
            assert.equal(
              lineCount(card, called),
              0,
              `seed ${seed} cards ${cardCount} opponent ${opponent.id} completed a line at call ${index + 1}`,
            );
          }
        }
        const winnerLines = lineCount(script.card, called);
        assert.ok(
          winnerLines <= (index === plan.sequence.length - 1 ? 2 : 1),
          `seed ${seed} cards ${cardCount} winner showed ${winnerLines} lines at call ${index + 1}`,
        );
      }

      assert.equal(lineCount(script.card, called), 2);
      assert.equal(completedPatterns(script.card, called).length, 2);
      const marked = [...called].filter((number) =>
        script.card.flat().includes(number),
      ).length;
      const expected = (24 * plan.sequence.length) / 75;
      assert.ok(
        Math.abs(marked - expected) <= 1.5,
        `seed ${seed} cards ${cardCount} marked ${marked}, expected about ${expected.toFixed(1)}`,
      );
    }
  }
});

test('a multi-card forced player only wins on the scripted card', () => {
  const script = buildForcedScript({ seed: 74001, slots: 60 });
  const forced = {
    id: 1,
    isBot: false,
    cards: [script.card, script.pool[0], script.pool[1]],
  };
  const others = Array.from({ length: 20 }, (_, index) => ({
    id: index + 2,
    isBot: false,
    cards: [script.pool[index + 2]],
  }));
  const plan = buildNaturalPlan({
    script,
    players: [forced, ...others],
    forcedPlayer: forced,
    cardCount: 23,
    random: seededRandom(74001),
  });

  assert.ok(plan);
  const called = new Set();
  for (const number of plan.sequence) called.add(number);
  assert.equal(lineCount(script.card, called), 2);
  assert.equal(lineCount(script.pool[0], called), 0);
  assert.equal(lineCount(script.pool[1], called), 0);
});

test('refuses to plan when the forced player no longer holds the scripted card', () => {
  const script = buildForcedScript({ seed: 75001, slots: 20 });
  const forced = { id: 1, isBot: false, cards: [script.pool[0]] };
  assert.equal(
    buildNaturalPlan({
      script,
      players: [forced],
      forcedPlayer: forced,
      cardCount: 1,
      random: seededRandom(75001),
    }),
    null,
  );
});

test('call-count ranges stay within a normal round', () => {
  assert.ok(naturalCallCount(1, () => 0) >= 48);
  assert.ok(naturalCallCount(1, () => 0.999) <= 50);
  assert.ok(naturalCallCount(432, () => 0) >= 24);
  assert.ok(naturalCallCount(432, () => 0.999) <= 30);
  for (const cardCount of [1, 10, 50, 120, 250, 432]) {
    const calls = naturalCallCount(cardCount, seededRandom(cardCount));
    assert.ok(calls >= 24 && calls <= 50, `${cardCount} cards -> ${calls} calls`);
  }
});
