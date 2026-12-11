import crypto from 'node:crypto';

/**
 * Receipt relay: Telebirr's receipt site only answers Ethiopian IPs, and this
 * server runs abroad. A phone in Ethiopia runs deploy/relay/relay.mjs, which
 * long-polls GET /api/relay/next for receipt links, opens each one from
 * Ethiopia and posts the page back to POST /api/relay/result/:id.
 *
 * The phone only makes outgoing requests, so it works on any Wi-Fi or mobile
 * data connection. Jobs live in memory: this app runs as a single instance,
 * and a lost job simply times out and the deposit is re-checked later.
 */

const ONLINE_WINDOW_MS = 120_000; // the phone checks in about once a minute
const OFFLINE_ALERT_MS = Number(process.env.RELAY_OFFLINE_ALERT_MS || 180_000);
const NEVER_CONNECTED_ALERT_MS = 5 * 60_000;
const DEFAULT_JOB_TIMEOUT_MS = 35_000;
const MAX_WAIT_MS = 55_000; // one long-poll ≈ one request a minute; jobs are still handed out instantly
const ALLOWED_HOST = 'transactioninfo.ethiotelecom.et';

const jobs = new Map(); // id -> job
const queue = []; // job ids not yet handed to the phone
const waiters = []; // phone long-polls waiting for a job
let lastSeenAt = 0;
const bootAt = Date.now();

function relayKey() {
  return String(process.env.RELAY_KEY || '').trim();
}

export function relayConfigured() {
  return relayKey().length >= 24;
}

export function relayOnline(now = Date.now()) {
  return relayConfigured() && now - lastSeenAt < ONLINE_WINDOW_MS;
}

export function checkRelayKey(provided) {
  if (!relayConfigured()) return false;
  const a = crypto.createHash('sha256').update(String(provided || '')).digest();
  const b = crypto.createHash('sha256').update(relayKey()).digest();
  return crypto.timingSafeEqual(a, b);
}

function markSeen() {
  lastSeenAt = Date.now();
}

/** Only Telebirr receipt pages may be sent to the phone. */
export function relayAllowsUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === ALLOWED_HOST && u.pathname.startsWith('/receipt');
  } catch {
    return false;
  }
}

function handOut(job) {
  job.takenAt = Date.now();
  return { id: job.id, url: job.url };
}

/**
 * Ask the phone to open `url`. Resolves with { status, body } or rejects when
 * the phone is offline, the job times out, or the phone reports an error.
 */
export function relayFetchText(url, { timeoutMs = DEFAULT_JOB_TIMEOUT_MS } = {}) {
  if (!relayAllowsUrl(url)) return Promise.reject(new Error('This link cannot be sent to the relay.'));
  if (!relayOnline()) return Promise.reject(new Error('The receipt relay phone is offline.'));
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const job = { id, url, createdAt: Date.now(), takenAt: null, resolve, reject, timer: null };
    job.timer = setTimeout(() => {
      jobs.delete(id);
      const i = queue.indexOf(id);
      if (i >= 0) queue.splice(i, 1);
      reject(new Error('The receipt relay did not answer in time.'));
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_JOB_TIMEOUT_MS));
    job.timer.unref?.();
    jobs.set(id, job);

    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(handOut(job));
    } else {
      queue.push(id);
    }
  });
}

/** Phone long-poll: the next job, or null after `waitMs` without one. */
export function takeNextJob(waitMs = MAX_WAIT_MS) {
  markSeen();
  while (queue.length) {
    const job = jobs.get(queue.shift());
    if (job) return Promise.resolve(handOut(job));
  }
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      markSeen();
      resolve(null);
    }, Math.min(MAX_WAIT_MS, Math.max(0, Number(waitMs) || 0)));
    waiter.timer.unref?.();
    waiters.push(waiter);
  });
}

/** Phone result for a job. Returns false for unknown or expired jobs. */
export function completeJob(id, { ok, status, body, error } = {}) {
  markSeen();
  const job = jobs.get(String(id));
  if (!job || !job.takenAt) return false;
  jobs.delete(job.id);
  clearTimeout(job.timer);
  if (ok) {
    job.resolve({ status: Number(status) || 0, body: String(body ?? '').slice(0, 1_000_000) });
  } else {
    job.reject(new Error(`Relay could not open the receipt: ${String(error || 'unknown error').slice(0, 200)}`));
  }
  return true;
}

export function relayStatus(now = Date.now()) {
  return {
    configured: relayConfigured(),
    online: relayOnline(now),
    lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
    secondsSinceSeen: lastSeenAt ? Math.round((now - lastSeenAt) / 1000) : null,
    queued: queue.length,
    inFlight: [...jobs.values()].filter((j) => j.takenAt).length,
  };
}

/**
 * Watch the phone and tell admins when it drops off or comes back. One alert
 * per change of state, never a stream of them.
 */
export function startRelayMonitor(sendAlert, { intervalMs = 30_000 } = {}) {
  if (!relayConfigured()) return null;
  let state = 'unknown'; // unknown | online | offline
  const check = () => {
    const now = Date.now();
    if (lastSeenAt && now - lastSeenAt < ONLINE_WINDOW_MS) {
      if (state === 'offline') {
        sendAlert('✅ Receipt relay phone is back online. Telebirr deposits are being verified automatically again.');
      }
      state = 'online';
      return;
    }
    const silentFor = lastSeenAt ? now - lastSeenAt : now - bootAt;
    const limit = lastSeenAt ? OFFLINE_ALERT_MS : NEVER_CONNECTED_ALERT_MS;
    if (state !== 'offline' && silentFor >= limit) {
      state = 'offline';
      const minutes = Math.round(silentFor / 60_000);
      sendAlert(
        lastSeenAt
          ? `⚠️ Receipt relay phone has been offline for ${minutes} min. Telebirr deposits will wait and be re-checked when it reconnects. Check its power, internet and the Termux app.`
          : `⚠️ Receipt relay phone has not connected since the server started ${minutes} min ago. Telebirr deposits cannot be verified automatically until it connects.`,
      );
    }
  };
  const timer = setInterval(check, intervalMs);
  timer.unref?.();
  return timer;
}

/** Test helper: forget all state. */
export function resetRelayForTests() {
  for (const job of jobs.values()) clearTimeout(job.timer);
  jobs.clear();
  queue.length = 0;
  for (const w of waiters.splice(0)) clearTimeout(w.timer);
  lastSeenAt = 0;
}
