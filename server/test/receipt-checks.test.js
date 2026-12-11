import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkReceiptDetails,
  parseReceiptDate,
  parseTelebirrReceipt,
  verifyReceiptLink,
} from '../src/receipts.js';
import {
  completeJob,
  relayAllowsUrl,
  relayFetchText,
  relayOnline,
  resetRelayForTests,
  takeNextJob,
} from '../src/relay.js';
import { eatStamp, telebirrReceiptHtml } from './fixtures/telebirr.js';

process.env.DEPOSIT_TELEBIRR_ACCOUNT = '0972449537';
process.env.DEPOSIT_TELEBIRR_NAME = 'Leul';

const LINK = 'https://transactioninfo.ethiotelecom.et/receipt/CHQ0FJ403O';
const SETTINGS = { depositMaxAgeHours: '24', depositPayerCheck: '1', depositRequirePhone: '0' };
const HOUR = 3_600_000;
const player = (over = {}) => ({ phone: '0911221234', createdAt: new Date(Date.now() - 30 * 24 * HOUR), ...over });
const check = (html, ctx = {}) =>
  checkReceiptDetails(parseTelebirrReceipt(html, 'CHQ0FJ403O'), {
    reference: 'CHQ0FJ403O',
    settings: SETTINGS,
    user: player(),
    ...ctx,
  });

test('reads every field of a real-layout Telebirr receipt', () => {
  const paidAt = '11-12-2026 11:05:29';
  const r = parseTelebirrReceipt(telebirrReceiptHtml({ paidAt, settled: '200', total: '202' }), 'CHQ0FJ403O');
  assert.equal(r.invoiceNo, 'CHQ0FJ403O');
  assert.equal(r.amountSantim, 20000); // settled amount, what the platform received
  assert.equal(r.totalPaidSantim, 20200);
  assert.equal(r.serviceFeeSantim, 174);
  assert.equal(r.status, 'Completed');
  assert.equal(r.payerName, 'Test Payer Person');
  assert.equal(r.payerPhone, '2519****1234');
  assert.equal(r.receiverName, 'Leul Test Receiver');
  assert.equal(r.receiverAccount, '2519****9537');
  assert.equal(r.paidAt, paidAt);
  assert.equal(r.paidAtIso, '2026-12-11T08:05:29.000Z');
});

test('receipt times are Addis Ababa time, day first', () => {
  assert.equal(parseReceiptDate('11-12-2026 11:05:29').toISOString(), '2026-12-11T08:05:29.000Z');
  assert.equal(parseReceiptDate('01-02-2026 00:30:00').toISOString(), '2026-01-31T21:30:00.000Z');
  assert.equal(parseReceiptDate('nonsense'), null);
  assert.equal(parseReceiptDate('32-13-2026 10:00:00'), null);
});

test('a good receipt passes every check', () => {
  assert.deepEqual(check(telebirrReceiptHtml()), { ok: true, reason: null, retryable: false });
});

test('wrong receiver account or name is refused', () => {
  const account = check(telebirrReceiptHtml({ receiverAccount: '2519****0000' }));
  assert.equal(account.ok, false);
  assert.equal(account.retryable, false);
  assert.match(account.reason, /different receiver/);

  const name = check(telebirrReceiptHtml({ receiverName: 'Someone Else' }));
  assert.equal(name.ok, false);
  assert.match(name.reason, /different receiver/);
});

test('an unreadable receiver is never credited', () => {
  const html = telebirrReceiptHtml().replace(/Credited Party name|Credited party account no/g, 'Something');
  const r = check(html);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Could not confirm the receiver/);
});

test('the transaction number must match the link', () => {
  const r = check(telebirrReceiptHtml({ invoiceNo: 'OTHER12345' }));
  assert.equal(r.ok, false);
  assert.equal(r.retryable, false);
  assert.match(r.reason, /does not match the link/);
});

test('old, future and pre-signup receipts are refused', () => {
  const old = check(telebirrReceiptHtml({ paidAt: eatStamp(new Date(Date.now() - 30 * HOUR)) }));
  assert.equal(old.ok, false);
  assert.match(old.reason, /more than 24 hours/);

  const future = check(telebirrReceiptHtml({ paidAt: eatStamp(new Date(Date.now() + 2 * HOUR)) }));
  assert.equal(future.ok, false);
  assert.match(future.reason, /in the future/);

  const early = check(telebirrReceiptHtml({ paidAt: eatStamp(new Date(Date.now() - 5 * HOUR)) }), {
    user: player({ createdAt: new Date(Date.now() - HOUR) }),
  });
  assert.equal(early.ok, false);
  assert.match(early.reason, /before this player's account was created/);
});

test('age is measured from submission, so a later re-check does not expire it', () => {
  const paid = new Date(Date.now() - 30 * HOUR);
  const r = check(telebirrReceiptHtml({ paidAt: eatStamp(paid) }), {
    submittedAt: new Date(paid.getTime() + 10 * 60_000),
    user: player({ createdAt: new Date(paid.getTime() - 24 * HOUR) }),
  });
  assert.equal(r.ok, true, r.reason);
});

test('the payer must be the player', () => {
  const r = check(telebirrReceiptHtml({ payerPhone: '2519****9999' }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /…9999.*…1234/);

  // Matching works for 09..., +251... and 251... phone formats.
  for (const phone of ['+251911221234', '251911221234', '0911221234']) {
    assert.equal(check(telebirrReceiptHtml(), { user: player({ phone }) }).ok, true, phone);
  }

  // The check can be switched off.
  const off = check(telebirrReceiptHtml({ payerPhone: '2519****9999' }), {
    settings: { ...SETTINGS, depositPayerCheck: '0' },
  });
  assert.equal(off.ok, true);
});

test('players without a phone pass unless a phone is required', () => {
  assert.equal(check(telebirrReceiptHtml(), { user: player({ phone: null }) }).ok, true);
  const required = check(telebirrReceiptHtml(), {
    user: player({ phone: null }),
    settings: { ...SETTINGS, depositRequirePhone: '1' },
  });
  assert.equal(required.ok, false);
  assert.match(required.reason, /no registered phone/);
});

test('a still-settling payment is retryable; a wrong receiver is not', () => {
  const pending = check(telebirrReceiptHtml({ status: 'Pending' }));
  assert.equal(pending.ok, false);
  assert.equal(pending.retryable, true);

  const mixed = check(telebirrReceiptHtml({ status: 'Pending', receiverAccount: '2519****0000' }));
  assert.equal(mixed.retryable, false);
});

test('the relay only accepts Telebirr receipt links', () => {
  assert.equal(relayAllowsUrl(LINK), true);
  assert.equal(relayAllowsUrl('https://example.com/receipt/X'), false);
  assert.equal(relayAllowsUrl('http://transactioninfo.ethiotelecom.et/receipt/X'), false);
  assert.equal(relayAllowsUrl('https://transactioninfo.ethiotelecom.et/admin'), false);
});

test('relay round trip: the phone picks up the link and returns the page', async () => {
  process.env.RELAY_KEY = 'test-relay-key-0123456789abcdef';
  resetRelayForTests();
  try {
    assert.equal(relayOnline(), false);
    await assert.rejects(relayFetchText(LINK), /offline/);

    // The phone's long-poll marks it online and waits for work.
    const poll = takeNextJob(5000);
    assert.equal(relayOnline(), true);

    const fetching = relayFetchText(LINK, { timeoutMs: 3000 });
    const job = await poll;
    assert.equal(job.url, LINK);
    assert.equal(completeJob(job.id, { ok: true, status: 200, body: '<html>receipt</html>' }), true);
    assert.deepEqual(await fetching, { status: 200, body: '<html>receipt</html>' });

    // A result for an unknown job is ignored.
    assert.equal(completeJob('nope', { ok: true, status: 200, body: 'x' }), false);

    // A job nobody answers times out.
    const slow = relayFetchText(LINK, { timeoutMs: 1000 });
    await takeNextJob(10);
    await assert.rejects(slow, /did not answer in time/);
  } finally {
    resetRelayForTests();
    delete process.env.RELAY_KEY;
  }
});

test('verifyReceiptLink reads Telebirr through the relay phone', async () => {
  process.env.RELAY_KEY = 'test-relay-key-0123456789abcdef';
  resetRelayForTests();
  try {
    const phone = (async () => {
      const job = await takeNextJob(5000);
      completeJob(job.id, { ok: true, status: 200, body: telebirrReceiptHtml({ settled: '250', total: '252' }) });
    })();
    // Let the phone's first poll register before the deposit comes in.
    await new Promise((r) => setTimeout(r, 10));
    const result = await verifyReceiptLink(LINK, { user: player(), settings: SETTINGS, relayTimeoutMs: 3000 });
    await phone;
    assert.equal(result.needsReview, false, result.reason);
    assert.equal(result.parsed.amountSantim, 25000);
  } finally {
    resetRelayForTests();
    delete process.env.RELAY_KEY;
  }
});

test('with the relay configured but offline, Telebirr is retried later, not fetched directly', async () => {
  process.env.RELAY_KEY = 'test-relay-key-0123456789abcdef';
  resetRelayForTests();
  try {
    const result = await verifyReceiptLink(LINK, { settings: SETTINGS });
    assert.equal(result.needsReview, true);
    assert.equal(result.retryable, true);
    assert.match(result.reason, /relay phone is offline/);
  } finally {
    resetRelayForTests();
    delete process.env.RELAY_KEY;
  }
});

test('a payer number approved before for this player is trusted', () => {
  const html = telebirrReceiptHtml({ payerPhone: '2519****9664' });
  const first = check(html);
  assert.equal(first.ok, false);
  assert.match(first.reason, /trusts this number/);

  const later = check(html, { knownPayers: ['2519****9664'] });
  assert.equal(later.ok, true, later.reason);

  // A player without a phone but with a trusted payer must use a trusted number.
  const stranger = check(telebirrReceiptHtml({ payerPhone: '2519****5555' }), {
    user: player({ phone: null }),
    knownPayers: ['2519****9664'],
  });
  assert.equal(stranger.ok, false);
});

test('several receiving accounts can be configured', () => {
  const saved = [process.env.DEPOSIT_TELEBIRR_ACCOUNT, process.env.DEPOSIT_TELEBIRR_NAME];
  process.env.DEPOSIT_TELEBIRR_ACCOUNT = '0911111879, 0922229783';
  process.env.DEPOSIT_TELEBIRR_NAME = 'Tsion, Bereket';
  try {
    const first = check(telebirrReceiptHtml({ receiverName: 'Tsion Test', receiverAccount: '2519****1879' }));
    const second = check(telebirrReceiptHtml({ receiverName: 'Bereket Test', receiverAccount: '2519****9783' }));
    assert.equal(first.ok, true, first.reason);
    assert.equal(second.ok, true, second.reason);
    // Name of one account with the number of the other is refused.
    const crossed = check(telebirrReceiptHtml({ receiverName: 'Tsion Test', receiverAccount: '2519****9783' }));
    assert.equal(crossed.ok, false);
    const other = check(telebirrReceiptHtml({ receiverName: 'Abebe Test', receiverAccount: '2519****0000' }));
    assert.equal(other.ok, false);
  } finally {
    [process.env.DEPOSIT_TELEBIRR_ACCOUNT, process.env.DEPOSIT_TELEBIRR_NAME] = saved;
  }
});
