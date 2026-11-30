import test from 'node:test';
import assert from 'node:assert/strict';
import { cardHasBingo } from '../src/bingo.js';
import { chooseForcedNumber, createForcedPlan } from '../src/forced-draw.js';

// Bingo cards are stored as card[column][row], so transpose readable rows.
function cardFromRows(rows) {
  return rows[0].map((_, col) => rows.map((row) => row[col]));
}

const FORCED_CARD = cardFromRows([
  [1, 2, 3, 4, 5],
  [16, 17, 18, 19, 20],
  [31, 32, 0, 34, 35],
  [46, 47, 48, 49, 50],
  [61, 62, 63, 64, 65],
]);

const OPPONENT_CARD = cardFromRows([
  [1, 6, 7, 8, 9],
  [16, 21, 22, 23, 24],
  [31, 36, 0, 38, 39],
  [46, 51, 52, 53, 54],
  [61, 62, 63, 64, 65],
]);

const OPPONENT_SECOND_CARD = cardFromRows([
  [1, 6, 7, 8, 9],
  [16, 2, 17, 18, 19],
  [31, 32, 0, 34, 35],
  [46, 47, 48, 53, 50],
  [61, 62, 63, 65, 64],
]);

const SAFE_OPPONENT_CARD = cardFromRows([
  [6, 7, 8, 9, 10],
  [21, 22, 23, 24, 25],
  [36, 37, 0, 39, 40],
  [51, 52, 53, 54, 55],
  [66, 67, 68, 69, 70],
]);

function player(id, card, isBot = false) {
  return { id, isBot, cards: [card] };
}

test('chooses a safe forced-card number over one that gives a real player a second pattern', () => {
  const called = new Set([1, 6, 7, 8, 9, 21, 53]);
  const forced = player(1, FORCED_CARD);
  const opponent = player(2, OPPONENT_CARD);

  assert.equal(cardHasBingo(opponent.cards, new Set([...called, 65])), true);
  assert.equal(cardHasBingo(opponent.cards, new Set([...called, 2])), false);

  const number = chooseForcedNumber({
    deck: [65, 2],
    called,
    players: [forced, opponent],
    forcedPlayer: forced,
  });

  assert.equal(number, 2);
});

test('rejects an opponent-winning number even when it would finish the forced player', () => {
  const called = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 17, 21, 49, 53]);
  const forced = player(1, FORCED_CARD);
  const opponent = player(2, OPPONENT_CARD);

  // 65 completes both the forced player and the opponent's second pattern.
  assert.equal(cardHasBingo(forced.cards, new Set([...called, 65])), true);
  assert.equal(cardHasBingo(opponent.cards, new Set([...called, 65])), true);

  const number = chooseForcedNumber({
    deck: [65, 16],
    called,
    players: [forced, opponent],
    forcedPlayer: forced,
  });

  assert.equal(number, 16);
});

test('ignores bot completions because bots are held from claiming', () => {
  const called = new Set([1, 6, 7, 8, 9, 21, 53]);
  const forced = player(1, FORCED_CARD);
  const bot = player(2, OPPONENT_CARD, true);

  assert.equal(cardHasBingo(bot.cards, new Set([...called, 65])), true);

  const number = chooseForcedNumber({
    deck: [65],
    called,
    players: [forced, bot],
    forcedPlayer: forced,
  });

  assert.equal(number, 65);
});

test('when no safe number exists, picks the one completing the fewest real players', () => {
  const called = new Set([1, 6, 7, 8, 9, 21, 53, 64]);
  const forced = player(1, FORCED_CARD);
  const opponentOne = player(2, OPPONENT_CARD);
  const opponentTwo = player(3, OPPONENT_CARD);
  const opponentThree = player(4, OPPONENT_SECOND_CARD);

  // 65 gives two opponents their second pattern; 2 gives only one.
  assert.equal(cardHasBingo(opponentOne.cards, new Set([...called, 65])), true);
  assert.equal(cardHasBingo(opponentTwo.cards, new Set([...called, 65])), true);
  assert.equal(cardHasBingo(opponentThree.cards, new Set([...called, 2])), true);

  const number = chooseForcedNumber({
    deck: [65, 2],
    called,
    players: [forced, opponentOne, opponentTwo, opponentThree],
    forcedPlayer: forced,
  });

  assert.equal(number, 2);
});

test('prefers the number that completes the forced player second pattern', () => {
  const called = new Set([1, 2, 3, 4, 5, 17, 49]);
  const forced = player(1, FORCED_CARD);
  const opponent = player(2, SAFE_OPPONENT_CARD);

  // 65 completes the forced player's main diagonal for their second pattern;
  // 16 is safe but does not complete a pattern yet.
  assert.equal(cardHasBingo(forced.cards, new Set([...called, 65])), true);
  assert.equal(cardHasBingo(forced.cards, new Set([...called, 16])), false);

  const number = chooseForcedNumber({
    deck: [16, 65],
    called,
    players: [forced, opponent],
    forcedPlayer: forced,
  });

  assert.equal(number, 65);
});

test('an opponent first pattern is not treated as a conflict', () => {
  const called = new Set([1, 21, 53]);
  const forced = player(1, FORCED_CARD);
  const opponent = player(2, OPPONENT_CARD);

  // This only completes the opponent's downward diagonal, not a second pattern.
  assert.equal(cardHasBingo(opponent.cards, new Set([...called, 65])), false);

  const number = chooseForcedNumber({
    deck: [65],
    called,
    players: [forced, opponent],
    forcedPlayer: forced,
  });

  assert.equal(number, 65);
});

test('returns null when there is no forced player or no matching card number', () => {
  const forced = player(1, FORCED_CARD);

  assert.equal(
    chooseForcedNumber({ deck: [1], called: new Set(), players: [], forcedPlayer: null }),
    null,
  );
  assert.equal(
    chooseForcedNumber({
      deck: [6],
      called: new Set(),
      players: [forced],
      forcedPlayer: forced,
    }),
    null,
  );
});

test('a planned forced win is held back until its target call', () => {
  const forced = player(1, FORCED_CARD);
  const called = new Set([1, 2, 3, 4, 5, 17, 49]);

  // 65 would complete the forced player immediately; 16 is still safe.
  assert.equal(cardHasBingo(forced.cards, new Set([...called, 65])), true);

  const early = chooseForcedNumber({
    deck: [65, 16],
    called,
    players: [forced],
    forcedPlayer: forced,
    targetCalled: 30,
    warmupCalls: 18,
  });

  assert.notEqual(early, 65);
  assert.equal(cardHasBingo(forced.cards, new Set([...called, early])), false);
});

test('a planned forced win completes when the target call arrives', () => {
  const forced = player(1, FORCED_CARD);
  const called = new Set([1, 2, 3, 4, 5, 17, 49]);

  const winning = chooseForcedNumber({
    deck: [65, 16],
    called,
    players: [forced],
    forcedPlayer: forced,
    targetCalled: 8,
    warmupCalls: 0,
  });

  assert.equal(winning, 65);
  assert.equal(cardHasBingo(forced.cards, new Set([...called, winning])), true);
});

test('the warm-up can draw a number outside the forced card', () => {
  const forced = player(1, FORCED_CARD);
  const called = new Set([1, 2, 3, 4, 5, 17, 49]);

  const number = chooseForcedNumber({
    deck: [6],
    called,
    players: [forced],
    forcedPlayer: forced,
    targetCalled: 30,
    warmupCalls: 18,
  });

  assert.equal(number, 6);
});

test('a planned forced win lands on the target call with exactly two patterns and a natural draw', async () => {
  const { generateCard, shuffleDeck, completedPatterns } = await import('../src/bingo.js');
  const { cardHasNumber } = await import('../src/marking.js');
  let onTarget = 0;
  let cardHeavyTail = 0;
  const runs = 60;
  for (let run = 0; run < runs; run += 1) {
    const forced = { id: 1, isBot: false, cards: [generateCard()] };
    const others = Array.from({ length: 6 }, (_, i) => ({ id: i + 2, isBot: false, cards: [generateCard()] }));
    const players = [forced, ...others];
    const deck = shuffleDeck();
    const called = new Set();
    const target = 28 + (run % 9);
    let wonAt = 0;
    // The engine commits one finish plan per round; rebuilding it on every
    // call lets the plan drift toward a nearly finished card and win early.
    const plan = createForcedPlan({ called, players, forcedPlayer: forced });
    assert.ok(plan, `run ${run} should have a safe finish plan`);
    while (deck.length && !wonAt) {
      let number = chooseForcedNumber({ deck, called, players, forcedPlayer: forced, targetCalled: target, plan });
      if (number == null) number = deck[deck.length - 1];
      deck.splice(deck.indexOf(number), 1);
      called.add(number);
      if (cardHasBingo(forced.cards, called)) wonAt = called.size;
    }
    assert.ok(wonAt > 0, 'forced player should eventually win');
    assert.ok(wonAt >= target, `won early at ${wonAt} (target ${target})`);
    assert.equal(completedPatterns(forced.cards[0], called).length, 2);
    if (wonAt === target) onTarget += 1;
    // The last 12 calls should not all be numbers from the forced card.
    const tail = [...called].slice(-12);
    if (tail.filter((n) => cardHasNumber(forced.cards[0], n)).length >= 10) cardHeavyTail += 1;
  }
  assert.ok(onTarget / runs > 0.8, `on target only ${onTarget}/${runs}`);
  assert.equal(cardHeavyTail, 0);
});

// Deterministic PRNG so the full-round regression below always plays the same.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededDeck(random) {
  const deck = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

test('a forced win never gives a real opponent a winning pattern', async () => {
  const { buildCardPool, completedPatterns } = await import('../src/bingo.js');
  const rounds = 8;
  for (let round = 0; round < rounds; round += 1) {
    const random = seededRandom(9000 + round);
    const pool = buildCardPool(9000 + round);
    const forced = { id: 1, isBot: false, cards: [pool[0]] };
    const opponents = Array.from({ length: 10 }, (_, index) => ({
      id: index + 2,
      isBot: false,
      cards: [pool[index + 1]],
    }));
    const players = [forced, ...opponents];
    const deck = seededDeck(random);
    const called = new Set();
    const target = 30 + (round % 7);
    let wonAt = 0;
    // The engine commits one finish plan per round and checks every draw
    // against it; mirror that here instead of rebuilding the plan each call.
    let plan = null;

    while (deck.length) {
      if (!plan) {
        plan = createForcedPlan({ called, players, forcedPlayer: forced, random });
      }
      let number = chooseForcedNumber({
        deck,
        called,
        players,
        forcedPlayer: forced,
        targetCalled: target,
        plan,
        random,
      });
      if (number == null) number = deck[deck.length - 1];
      deck.splice(deck.indexOf(number), 1);
      called.add(number);

      const opponentWon = opponents.some((opponent) => cardHasBingo(opponent.cards, called));
      assert.equal(
        opponentWon,
        false,
        `round ${round}, call ${called.size}: a real opponent completed a winning pattern`,
      );
      if (cardHasBingo(forced.cards, called)) {
        wonAt = called.size;
        break;
      }
    }

    assert.ok(wonAt >= target, `round ${round} won at ${wonAt}, before target ${target}`);
    assert.ok(wonAt <= target + 10, `round ${round} dragged to ${wonAt} calls (target ${target})`);
    assert.equal(completedPatterns(forced.cards[0], called).length, 2);
  }
});

test('a forced win never completes a second pattern for multi-card opponents', async () => {
  const { buildCardPool, completedPatterns } = await import('../src/bingo.js');
  const rounds = 8;
  const opponents = 12;
  const cardsEach = 3;
  for (let round = 0; round < rounds; round += 1) {
    const random = seededRandom(12000 + round);
    const pool = buildCardPool(12000 + round);
    let cursor = 0;
    const forced = { id: 1, isBot: false, cards: [pool[cursor++]] };
    const others = Array.from({ length: opponents }, (_, index) => ({
      id: index + 2,
      isBot: false,
      cards: Array.from({ length: cardsEach }, () => pool[cursor++]),
    }));
    const players = [forced, ...others];
    const deck = seededDeck(random);
    const called = new Set();
    const target = 30 + (round % 5);
    const plan = createForcedPlan({ called, players, forcedPlayer: forced, random });
    assert.ok(plan, `round ${round} should have a safe finish plan`);
    let wonAt = 0;

    while (deck.length) {
      let number = chooseForcedNumber({
        deck,
        called,
        players,
        forcedPlayer: forced,
        targetCalled: target,
        plan,
        random,
      });
      if (number == null) number = deck[deck.length - 1];
      deck.splice(deck.indexOf(number), 1);
      called.add(number);

      const opponentWon = others.some((opponent) => cardHasBingo(opponent.cards, called));
      assert.equal(
        opponentWon,
        false,
        `round ${round}, call ${called.size}: a multi-card opponent completed a winning pattern`,
      );
      if (cardHasBingo(forced.cards, called)) {
        wonAt = called.size;
        break;
      }
    }

    // Finishing a call or two early is fine when no safe filler is left; the
    // finish must never be dragged deep into the round.
    assert.ok(wonAt >= target - 2, `round ${round} won at ${wonAt}, before target ${target}`);
    assert.ok(wonAt <= target + 10, `round ${round} dragged to ${wonAt} calls (target ${target})`);
    assert.equal(completedPatterns(forced.cards[0], called).length, 2);
  }
});

test('extra calls while the forced win waits for its claim keep the announced card at two patterns', async () => {
  const { buildCardPool, completedPatterns, winningCardFor } = await import('../src/bingo.js');
  const rounds = 6;
  for (let round = 0; round < rounds; round += 1) {
    const random = seededRandom(33000 + round);
    const pool = buildCardPool(33000 + round);
    const forced = { id: 1, isBot: false, cards: [pool[0]] };
    const others = Array.from({ length: 14 }, (_, index) => ({
      id: index + 2,
      isBot: false,
      cards: [pool[index + 1]],
    }));
    const players = [forced, ...others];
    const deck = seededDeck(random);
    const called = new Set();
    const target = 29 + (round % 6);
    const plan = createForcedPlan({ called, players, forcedPlayer: forced, random });
    assert.ok(plan, `round ${round} should have a safe finish plan`);

    while (deck.length) {
      let number = chooseForcedNumber({
        deck,
        called,
        players,
        forcedPlayer: forced,
        targetCalled: target,
        plan,
        random,
      });
      if (number == null) number = deck[deck.length - 1];
      deck.splice(deck.indexOf(number), 1);
      called.add(number);
      if (cardHasBingo(forced.cards, called)) break;
    }
    assert.equal(completedPatterns(forced.cards[0], called).length, 2);

    // The engine keeps calling while a real forced winner has not pressed
    // BINGO yet (and while a forced bot waits out its claim delay). Those extra
    // calls must not add a third pattern or hand an opponent a winning card.
    for (let extra = 0; extra < 10 && deck.length; extra += 1) {
      let number = chooseForcedNumber({
        deck,
        called,
        players,
        forcedPlayer: forced,
        targetCalled: target,
        plan,
        random,
      });
      // No safe number left while the claim is pending: the engine holds the
      // draw instead of picking a number that could complete an opponent.
      if (number == null) continue;
      deck.splice(deck.indexOf(number), 1);
      called.add(number);

      assert.equal(
        completedPatterns(forced.cards[0], called).length,
        2,
        `round ${round}, +${extra + 1} call: the forced card grew past two patterns`,
      );
      assert.equal(
        others.some((opponent) => cardHasBingo(opponent.cards, called)),
        false,
        `round ${round}, +${extra + 1} call: a real opponent completed bingo during the claim window`,
      );
    }

    // What the result screen receives: the marked card must still show exactly
    // the two patterns it won with.
    const marks = forced.cards.map((card) =>
      new Set(card.flat().filter((number) => number === 0 || called.has(number))),
    );
    const shown = winningCardFor(forced.cards, marks);
    assert.ok(shown, `round ${round} should still show a winning card`);
    assert.equal(completedPatterns(forced.cards[shown.index], marks[shown.index]).length, 2);
  }
});

test('after the forced player has bingo, calls avoid their card', async () => {
  const forced = player(1, FORCED_CARD);
  const called = new Set([1, 2, 3, 4, 5, 17, 49, 65]);
  assert.equal(cardHasBingo(forced.cards, called), true);
  const number = chooseForcedNumber({
    deck: [16, 6],
    called,
    players: [forced],
    forcedPlayer: forced,
    targetCalled: 8,
  });
  assert.equal(number, 6);
});
