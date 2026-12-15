import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123:TEST';
const { deliverBroadcastMessage, getBroadcastJob, startBroadcastTelegram } = await import(
  '../src/telegram.js'
);
const { prisma } = await import('../src/db.js');

test('a short photo broadcast uses sendPhoto with the text as caption', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  const ok = await deliverBroadcastMessage(
    '12345',
    'Hello players',
    'https://example.com/ad.jpg',
    fetchImpl,
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/sendPhoto$/);
  assert.equal(calls[0].body.photo, 'https://example.com/ad.jpg');
  assert.equal(calls[0].body.caption, 'Hello players');
});

test('a long photo broadcast falls back to one text message with the image link', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const text = 'x'.repeat(1500);

  const ok = await deliverBroadcastMessage(
    '12345',
    text,
    'https://example.com/ad.jpg',
    fetchImpl,
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/sendMessage$/);
  assert.equal(calls[0].body.text, `${text}\n\nhttps://example.com/ad.jpg`);
  assert.equal(calls[0].body.disable_web_page_preview, false);
});

test('a rejected photo falls back to a text message', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return calls.length === 1 ? { ok: false, status: 400 } : { ok: true, status: 200 };
  };

  const ok = await deliverBroadcastMessage(
    '12345',
    'Hello',
    'https://example.com/ad.jpg',
    fetchImpl,
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/sendPhoto$/);
  assert.match(calls[1].url, /\/sendMessage$/);
  assert.match(calls[1].body.text, /https:\/\/example\.com\/ad\.jpg$/);
});

test('a blocked player is a failed delivery without a second attempt', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: false, status: 403 };
  };

  const ok = await deliverBroadcastMessage(
    '12345',
    'Hello',
    'https://example.com/ad.jpg',
    fetchImpl,
  );
  assert.equal(ok, false);
  assert.equal(calls.length, 1);
});

test('a broadcast runs in the background and reports progress', async () => {
  const stamp = Date.now();
  const marker = `broadcast-test-${stamp}`;
  const ids = [`9${stamp}1`, `9${stamp}2`];
  const created = [];
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  try {
    for (const telegramId of ids) {
      created.push(
        await prisma.user.create({ data: { telegramId, firstName: `Broadcast ${marker}` } }),
      );
    }

    const started = await startBroadcastTelegram(marker, null);
    assert.equal(started.sending, true);
    assert.ok(started.total >= 2);
    // A second broadcast waits for the first one to finish.
    assert.equal(await startBroadcastTelegram(marker, null), null);

    for (let i = 0; i < 200 && getBroadcastJob().status === 'sending'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const job = getBroadcastJob();
    assert.equal(job.status, 'done');
    assert.equal(job.sending, false);
    assert.equal(job.sent, 2);
    assert.equal(job.failed, job.total - 2);
    assert.equal(calls.length, 2);
    assert.ok(job.finishedAt);
  } finally {
    globalThis.fetch = realFetch;
    if (created.length) {
      await prisma.user.deleteMany({ where: { id: { in: created.map((user) => user.id) } } });
    }
    await prisma.adminAction.deleteMany({
      where: { actionType: 'broadcast', details: { contains: marker } },
    });
  }
});
