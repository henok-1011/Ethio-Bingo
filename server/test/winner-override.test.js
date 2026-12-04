import test from 'node:test';
import assert from 'node:assert/strict';
import { queuedWinnerSetting } from '../src/engine.js';

test('a bot override stays queued after it reaches a round', () => {
  assert.equal(queuedWinnerSetting({ type: 'bot' }, 'waiting'), '{"type":"bot"}');
  assert.equal(queuedWinnerSetting({ type: 'bot' }, 'calling'), '{"type":"bot"}');
  assert.equal(queuedWinnerSetting({ type: 'bot' }, null), '{"type":"bot"}');
});

test('a player override is consumed once applied', () => {
  assert.equal(queuedWinnerSetting({ type: 'user', userId: 7 }, 'waiting'), 'none');
  assert.equal(queuedWinnerSetting({ type: 'user', userId: 7 }, 'calling'), 'none');
});

test('an unapplied player override is queued and replaces a standing bot', () => {
  assert.equal(
    queuedWinnerSetting({ type: 'user', userId: 7, name: 'Selam' }, null),
    '{"type":"user","userId":7,"name":"Selam"}',
  );
});
