// Ethio Bingo receipt relay — runs on an Android phone in Ethiopia (Termux).
//
// Telebirr's receipt site only answers Ethiopian internet connections, and the
// game server runs abroad. This program asks the server for receipt links,
// opens each one from here, and sends the page back. It only makes outgoing
// requests, so it works on any Wi-Fi or mobile data without router setup.
//
//   RELAY_SERVER=https://your-app.up.railway.app RELAY_KEY=... node relay.mjs
//
// Needs Node.js 18 or newer (Termux: pkg install nodejs). No other packages.

const RAW_SERVER = String(process.env.RELAY_SERVER || '').trim();
let SERVER = '';
try {
  const parsed = new URL(RAW_SERVER);
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') SERVER = parsed.origin;
} catch {
  // handled below
}
const KEY = String(process.env.RELAY_KEY || '').trim();
const ALLOWED_HOST = 'transactioninfo.ethiotelecom.et';
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BODY = 900_000;

if (!SERVER || KEY.length < 24) {
  console.error('Set RELAY_SERVER (https://...) and RELAY_KEY (the same value as on the server).');
  process.exit(1);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function allowed(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === ALLOWED_HOST && u.pathname.startsWith('/receipt');
  } catch {
    return false;
  }
}

async function openReceipt(url) {
  const res = await fetch(url, {
    redirect: 'error',
    headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (Linux; Android) EthioBingoRelay/1.0' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = (await res.text()).slice(0, MAX_BODY);
  return { status: res.status, body };
}

async function report(id, result) {
  await fetch(`${SERVER}/api/relay/result/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-relay-key': KEY },
    body: JSON.stringify(result),
    signal: AbortSignal.timeout(20_000),
  });
}

async function handle(job) {
  if (!allowed(job.url)) {
    log('refused a link that is not a Telebirr receipt');
    return report(job.id, { ok: false, error: 'not a Telebirr receipt link' });
  }
  const started = Date.now();
  let lastError = 'unknown error';
  // Telebirr is sometimes slow; one quick retry is worth it.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const page = await openReceipt(job.url);
      log(`receipt opened: HTTP ${page.status}, ${page.body.length} bytes, ${Date.now() - started} ms`);
      return report(job.id, { ok: true, status: page.status, body: page.body });
    } catch (err) {
      lastError = `${err.name}: ${err.cause?.code || err.message}`;
      log(`attempt ${attempt} failed: ${lastError}`);
    }
  }
  return report(job.id, { ok: false, error: lastError });
}

async function main() {
  log(`relay started, server ${SERVER}`);
  let failures = 0;
  for (;;) {
    try {
      const res = await fetch(`${SERVER}/api/relay/next?wait=55000`, {
        headers: { 'x-relay-key': KEY },
        signal: AbortSignal.timeout(75_000),
      });
      if (res.status === 401) {
        log('the server rejected RELAY_KEY; check it matches the server. Retrying in 60s.');
        await sleep(60_000);
        continue;
      }
      if (res.status === 204) {
        failures = 0;
        continue;
      }
      if (!res.ok) throw new Error(`server answered HTTP ${res.status}`);
      failures = 0;
      const text = await res.text();
      let job;
      try {
        job = JSON.parse(text);
      } catch {
        throw new Error('server answered with a web page, not the relay. Use the base address only, without /admin.');
      }
      // Do not wait: keep polling while this receipt opens.
      handle(job).catch((err) => log('could not report result:', err.message));
    } catch (err) {
      failures += 1;
      const wait = Math.min(60_000, 2_000 * failures);
      log(`server unreachable (${err.cause?.code || err.message}); retrying in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

main();
