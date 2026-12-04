import test from 'node:test';
import assert from 'node:assert/strict';
import { botJoinDelays, botSeatTarget, isBotAuto, randomBotName } from '../src/bots.js';

test('auto mode varies the table without exceeding the configured maximum', () => {
  assert.equal(isBotAuto({}), true);
  assert.equal(botSeatTarget({ botCount: '8' }, () => 0), 4);
  assert.equal(botSeatTarget({ botCount: '8' }, () => 0.999), 8);
  assert.equal(botSeatTarget({ botCount: '50' }, () => 0), 43);
  assert.equal(botSeatTarget({ botCount: '50' }, () => 0.999), 50);
  assert.equal(botSeatTarget({ botCount: '0' }), 0);
  // The field value is the ceiling, so numbers above the old 50 cap work too.
  assert.equal(botSeatTarget({ botCount: '99' }, () => 0), 92);
  assert.equal(botSeatTarget({ botCount: '99' }, () => 0.999), 99);
});

test('auto mode never exceeds a maximum below the normal floor of four', () => {
  assert.equal(botSeatTarget({ botCount: '1' }), 1);
  assert.equal(botSeatTarget({ botCount: '2' }), 2);
  assert.equal(botSeatTarget({ botCount: '3' }), 3);
  assert.equal(botSeatTarget({ botCount: '4' }), 4);
});

test('manual mode uses the exact count', () => {
  assert.equal(isBotAuto({ botAuto: '0' }), false);
  assert.equal(botSeatTarget({ botAuto: '0', botCount: '0' }), 0);
  assert.equal(botSeatTarget({ botAuto: '0', botCount: '51' }), 51);
  assert.equal(botSeatTarget({ botAuto: '0', botCount: '137' }), 137);
  assert.equal(botSeatTarget({ botAuto: '0', botCount: '1000' }), 1000);
});

test('invalid stored bot counts do not produce unsafe loops', () => {
  assert.equal(botSeatTarget({ botAuto: '0', botCount: 'not-a-number' }), 0);
  assert.equal(botSeatTarget({ botCount: 'not-a-number' }), 0);
});

test('bots buy cards across the waiting window instead of all at once', () => {
  const delays = botJoinDelays(8, 30_000, () => 0.5);
  assert.equal(delays.length, 8);
  assert.ok(delays.every((delay) => delay > 0 && delay < 30_000));
  assert.ok(delays[7] - delays[0] > 15_000);
  assert.ok(new Set(delays).size > 1);
});

test('bot join timing stays inside short and long buying windows', () => {
  const short = botJoinDelays(5, 5_000, () => 0);
  const long = botJoinDelays(50, 30_000, () => 0.999);
  assert.ok(short.every((delay) => delay >= 0 && delay < 5_000));
  assert.ok(short[4] > short[0]);
  assert.ok(long.every((delay) => delay >= 0 && delay < 30_000));
  assert.ok(long[49] > long[0]);
  assert.deepEqual(botJoinDelays(0, 30_000), []);
  assert.deepEqual(botJoinDelays(3, 0), []);
});

function emojiCount(name) {
  const suffix = name.split(' ')[1] || '';
  return [...suffix].filter((char) => /\p{Extended_Pictographic}/u.test(char)).length;
}

test('bot names use a large pool of formal names and natural short forms', () => {
  const used = new Set();
  for (let index = 0; index < 150; index += 1) {
    const name = randomBotName(used, () => 0.5);
    assert.match(name, /^[A-Z][a-z]+$/);
    assert.doesNotMatch(name, /Player|\d|Lucky|King|Boss/i);
  }
  assert.equal(used.size, 150);
});

test('emoji names are uncommon and can carry one to three emojis', () => {
  const plain = randomBotName(new Set(), () => 0.5);
  assert.match(plain, /^[A-Z][a-z]+$/);

  const tripleValues = [0, 0.1, 0.01, 0.1, 0.1, 0.1];
  const triple = randomBotName(new Set(), () => tripleValues.shift() ?? 0.5);
  assert.equal(emojiCount(triple), 3);

  const doubleValues = [0, 0.1, 0.1, 0.1, 0.1];
  const double = randomBotName(new Set(), () => doubleValues.shift() ?? 0.5);
  assert.equal(emojiCount(double), 2);

  const singleValues = [0, 0.1, 0.9, 0.1];
  const single = randomBotName(new Set(), () => singleValues.shift() ?? 0.5);
  assert.equal(emojiCount(single), 1);
});

test('most bot names stay plain', () => {
  let seed = 123456789;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  let emojiNames = 0;
  let multi = 0;
  const total = 300;
  for (let index = 0; index < total; index += 1) {
    const name = randomBotName(new Set(), random);
    const count = emojiCount(name);
    if (count > 0) emojiNames += 1;
    if (count >= 2) multi += 1;
  }
  assert.ok(emojiNames > 0, 'expected some emoji names');
  assert.ok(emojiNames < total * 0.35, `emoji names ${emojiNames}/${total}`);
  assert.ok(multi > 0, 'expected at least one multi-emoji name');
});
