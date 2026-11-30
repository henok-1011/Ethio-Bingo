import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCardPool, completedPatterns } from '../src/bingo.js';
import { chooseForcedNumber, createForcedPlan } from '../src/forced-draw.js';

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
const LINES = [...ROWS, MAIN_DIAGONAL, UPWARD_DIAGONAL, FOUR_CORNERS];
const LINE_IDS = [
  ...ROWS.map((_, row) => `row:${row}`),
  'main',
  'up',
  'corners',
];

function lineIds(card, called) {
  const ids = [];
  LINES.forEach((cells, index) => {
    const complete = cells.every(([col, row]) => {
      const number = card?.[col]?.[row];
      return number === 0 || called.has(number);
    });
    if (complete) ids.push(LINE_IDS[index]);
  });
  return ids;
}

function lineCount(card, called) {
  return lineIds(card, called).length;
}

function cardFromRows(rows) {
  return rows[0].map((_, col) => rows.map((row) => row[col]));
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

const DECK = Array.from({ length: 75 }, (_, index) => index + 1);

function makeTable(seed, opponents, cardsEach = 1, forcedCards = 1) {
  const pool = buildCardPool(seed);
  let cursor = 0;
  const forced = {
    id: 1,
    isBot: false,
    cards: Array.from({ length: forcedCards }, () => pool[cursor++]),
  };
  const others = Array.from({ length: opponents }, (_, index) => ({
    id: index + 2,
    isBot: false,
    cards: Array.from({ length: cardsEach }, () => pool[cursor++]),
  }));
  return { forced, others, players: [forced, ...others] };
}

function replay(plan, forced, others) {
  const called = new Set();
  for (const number of plan.sequence) {
    called.add(number);
    for (const opponent of others) {
      for (const card of opponent.cards) {
        assert.equal(
          lineCount(card, called),
          0,
          `real opponent ${opponent.id} showed a line at call ${called.size}`,
        );
      }
    }
  }
  const card = forced.cards[plan.cardIndex];
  assert.equal(lineCount(card, called), 2);
  return called;
}

test('builds the fast 13-call sequence: 5 winner numbers, 3 randoms, 3 winner numbers, 1 random, final', () => {
  const { forced, players } = makeTable(41001, 0);
  const plan = createForcedPlan({
    players,
    forcedPlayer: forced,
    called: new Set(),
    deck: DECK,
    random: seededRandom(41001),
  });

  assert.ok(plan);
  assert.equal(plan.sequence.length, 13);
  assert.equal(plan.numbers.length, 9);
  assert.equal(new Set(plan.sequence).size, 13);

  const card = forced.cards[0];
  const printed = new Set(card.flat().filter(Boolean));
  const sequence = plan.sequence;

  // First five calls are all on the winner's card.
  for (const number of sequence.slice(0, 5)) {
    assert.ok(printed.has(number), `first block ${number} should be on the card`);
  }
  // Three random calls that are not on the card.
  for (const number of sequence.slice(5, 8)) {
    assert.ok(!printed.has(number), `random block ${number} should be off the card`);
  }
  // Three more of the winner's numbers.
  for (const number of sequence.slice(8, 11)) {
    assert.ok(printed.has(number), `winner block ${number} should be on the card`);
  }
  // One random call, then the final winning number.
  assert.ok(!printed.has(sequence[11]));
  assert.equal(sequence[12], plan.finish);
  assert.ok(printed.has(sequence[12]));

  const called = new Set();
  for (let index = 0; index < sequence.length; index += 1) {
    called.add(sequence[index]);
    assert.ok(
      lineCount(card, called) <= (index === sequence.length - 1 ? 2 : 1),
      `card showed ${lineCount(card, called)} lines at call ${index + 1}`,
    );
  }
  assert.equal(lineCount(card, called), 2);
  assert.deepEqual([...plan.ids].sort(), lineIds(card, called).sort());
  assert.equal(completedPatterns(card, called).length, 2);
});

test('no real opponent completes a line at any call', () => {
  for (let run = 0; run < 10; run += 1) {
    const { forced, others, players } = makeTable(42000 + run, 6);
    const plan = createForcedPlan({
      players,
      forcedPlayer: forced,
      called: new Set(),
      deck: DECK,
      random: seededRandom(42000 + run),
    });
    assert.ok(plan, `run ${run} should find a safe plan`);
    replay(plan, forced, others);
  }
});

test('multi-card real opponents never complete even one line', () => {
  for (let run = 0; run < 6; run += 1) {
    const { forced, others, players } = makeTable(43000 + run, 12, 3);
    const plan = createForcedPlan({
      players,
      forcedPlayer: forced,
      called: new Set(),
      deck: DECK,
      random: seededRandom(43000 + run),
    });
    assert.ok(plan, `run ${run} should find a safe plan`);
    replay(plan, forced, others);
  }
});

test('a production-size table (30 players x 3 cards) still gets a 13-call plan', () => {
  for (let run = 0; run < 3; run += 1) {
    const { forced, others, players } = makeTable(44000 + run, 30, 3);
    const plan = createForcedPlan({
      players,
      forcedPlayer: forced,
      called: new Set(),
      deck: DECK,
      random: seededRandom(44000 + run),
    });
    assert.ok(plan, `run ${run} should find a safe plan`);
    assert.equal(plan.sequence.length, 13);
    replay(plan, forced, others);
  }
});

test('a mid-round plan starts from the calls already made and still ends on two lines', () => {
  const { forced, others, players } = makeTable(45001, 5);
  const called = new Set([forced.cards[0][0][0], forced.cards[0][1][0], forced.cards[0][2][1]]);
  const plan = createForcedPlan({
    players,
    forcedPlayer: forced,
    called,
    deck: DECK.filter((number) => !called.has(number)),
    random: seededRandom(45001),
  });

  assert.ok(plan);
  assert.equal(plan.startCalled, called.size);
  assert.ok(plan.sequence.length <= 13);
  assert.ok(plan.sequence.slice(0, Math.min(5, plan.sequence.length)).every((n) => plan.numbers.includes(n)));

  const seen = new Set(called);
  for (const number of plan.sequence) {
    seen.add(number);
    for (const opponent of others) {
      for (const card of opponent.cards) assert.equal(lineCount(card, seen), 0);
    }
  }
  assert.equal(lineCount(forced.cards[plan.cardIndex], seen), 2);
});

test('refuses to plan when a real opponent already holds two lines', () => {
  const forcedCard = cardFromRows([
    [6, 7, 8, 9, 10],
    [21, 22, 23, 24, 25],
    [36, 37, 0, 39, 40],
    [51, 52, 53, 54, 55],
    [66, 67, 68, 69, 70],
  ]);
  const opponentCard = cardFromRows([
    [1, 2, 3, 4, 5],
    [16, 17, 18, 19, 20],
    [31, 32, 0, 34, 35],
    [46, 47, 48, 49, 50],
    [61, 62, 63, 64, 65],
  ]);
  const called = new Set([1, 2, 3, 4, 5, 17, 49, 65]);
  assert.ok(lineCount(opponentCard, called) >= 2);

  const forced = { id: 1, isBot: false, cards: [forcedCard] };
  const opponent = { id: 2, isBot: false, cards: [opponentCard] };
  assert.equal(
    createForcedPlan({
      players: [forced, opponent],
      forcedPlayer: forced,
      called,
      deck: DECK.filter((number) => !called.has(number)),
      random: seededRandom(46),
    }),
    null,
  );
});

test('bot cards are ignored, because bots are held from claiming', () => {
  const { forced } = makeTable(47001, 0);
  const shared = forced.cards[0];
  const bot = { id: 2, isBot: true, cards: [shared] };
  const plan = createForcedPlan({
    players: [forced, bot],
    forcedPlayer: forced,
    called: new Set(),
    deck: DECK,
    random: seededRandom(47001),
  });

  assert.ok(plan);
  const called = new Set(plan.sequence);
  // The bot shares the same card, so it also ends on two lines. That is fine:
  // only real opponents are guaranteed to stay clean.
  assert.equal(lineCount(shared, called), 2);
});

test('a forced player with three cards never shows more than two lines', () => {
  const { forced, others, players } = makeTable(48001, 10, 1, 3);
  const plan = createForcedPlan({
    players,
    forcedPlayer: forced,
    called: new Set(),
    deck: DECK,
    random: seededRandom(48001),
  });

  assert.ok(plan);
  const called = new Set();
  for (const number of plan.sequence) {
    called.add(number);
    for (const card of forced.cards) {
      assert.ok(
        lineCount(card, called) <= 2,
        `a forced card grew past two lines at call ${called.size}`,
      );
    }
    for (const opponent of others) {
      for (const card of opponent.cards) assert.equal(lineCount(card, called), 0);
    }
  }
  assert.equal(lineCount(forced.cards[plan.cardIndex], called), 2);
});

test('chooseForcedNumber plays the committed sequence in order, then returns null', () => {
  const { forced, players } = makeTable(49001, 0);
  const plan = createForcedPlan({
    players,
    forcedPlayer: forced,
    called: new Set(),
    deck: DECK,
    random: seededRandom(49001),
  });
  assert.ok(plan);

  const deck = [...DECK];
  const called = new Set();
  for (const expected of plan.sequence) {
    const number = chooseForcedNumber({ deck, called, forcedPlayer: forced, plan });
    assert.equal(number, expected);
    deck.splice(deck.indexOf(number), 1);
    called.add(number);
  }

  // Sequence exhausted: the engine holds the draw instead of drawing blind.
  assert.equal(chooseForcedNumber({ deck, called, forcedPlayer: forced, plan }), null);
});

test('chooseForcedNumber never falls back to an unplanned number', () => {
  const { forced } = makeTable(50001, 0);
  assert.equal(
    chooseForcedNumber({
      deck: [...DECK],
      called: new Set(),
      forcedPlayer: forced,
      plan: null,
    }),
    null,
  );
});
