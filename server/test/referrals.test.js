import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentCardCommissionSantim,
  cardCommissionForCashSantim,
  cardCommissionNote,
  cardPurchaseCommissionSantim,
  makeReferralCode,
} from '../src/agents.js';

test('agent commission defaults to 50 santim per successful card purchase', () => {
  assert.equal(agentCardCommissionSantim(), 50);
  assert.equal(cardPurchaseCommissionSantim(0), 0);
  assert.equal(cardPurchaseCommissionSantim(1), 50);
  assert.equal(cardPurchaseCommissionSantim(3), 150);
  assert.equal(cardPurchaseCommissionSantim(10), 500);
});

test('agent commission follows the configured per-card rate', () => {
  assert.equal(agentCardCommissionSantim({ agentCardCommission: '125' }), 125);
  assert.equal(agentCardCommissionSantim({ agentCardCommission: '0' }), 0);
  assert.equal(agentCardCommissionSantim({ agentCardCommission: 'nope' }), 50);
  assert.equal(agentCardCommissionSantim({ agentCardCommission: '-5' }), 0);
  assert.equal(cardPurchaseCommissionSantim(3, 125), 375);
  assert.equal(cardPurchaseCommissionSantim(3, 0), 0);
});

test('bonus money pays no agent commission', () => {
  assert.equal(cardCommissionForCashSantim(50, 2000, 2000), 50);
  assert.equal(cardCommissionForCashSantim(50, 1000, 2000), 25);
  assert.equal(cardCommissionForCashSantim(50, 0, 2000), 0);
  assert.equal(cardCommissionForCashSantim(0, 2000, 2000), 0);
  assert.equal(cardCommissionForCashSantim(50, 2000, 0), 0);
});

test('commission notes identify the game and card for audit and reversal', () => {
  assert.equal(cardCommissionNote(12, 34), '[game:12] Card #34');
});

test('referral codes are uppercase, short and prefixed by the name', () => {
  const code = makeReferralCode('Selam');
  assert.match(code, /^SELA[0-9A-Z]{5}$/);
  assert.match(makeReferralCode(null), /^AG[0-9A-Z]{5}$/);
});
