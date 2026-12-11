import crypto from 'node:crypto';
import { AppError } from './util.js';
import { field } from './field.js';
import { getSettings } from './settings.js';
import { relayConfigured, relayFetchText, relayOnline } from './relay.js';

/**
 * Telebirr / CBE receipt-link verification.
 *
 * Players paste the receipt link they received from Telebirr or the CBE app.
 * The server fetches the official receipt page, extracts the amount, status,
 * reference and receiving account, and only credits when the money went to the
 * configured platform account.
 *
 * Notes:
 *  - Only official receipt hosts are fetched (SSRF allowlist).
 *  - Telebirr's receipt endpoint is sometimes reachable only from Ethiopia. If
 *    the fetch fails, the deposit is sent to admin review instead of credited.
 *  - CBE's public receipt API headers are not formally documented; they can be
 *    overridden with CBE_APP_ID / CBE_APP_VERSION, and a failure falls back to
 *    review.
 */
const TELEBIRR_HOST = 'transactioninfo.ethiotelecom.et';
const CBE_SHORT_HOST = 'mbreciept.cbe.com.et';
const CBE_API_HOST = 'mb.cbe.com.et';
const CBEBIRR_HOST = 'cbepay1.cbe.com.et';
const CBE_PDF_HOST = 'apps.cbe.com.et';

const MAX_BODY_BYTES = 1_000_000;
const FETCH_TIMEOUT_MS = Number(process.env.RECEIPT_FETCH_TIMEOUT_MS || 12000);
const CBE_APP_ID = process.env.CBE_APP_ID || 'd1292e42-7400-49de-a2d3-9731caa4c819';
const CBE_APP_VERSION = process.env.CBE_APP_VERSION || '0a01980b-9859-1369-8198-59f403820000';

/**
 * Accounts a receipt may be paid to. Each env value may list several accounts
 * separated by commas, with names in the same order, e.g.
 *   DEPOSIT_TELEBIRR_ACCOUNT=0911111879,0922229783
 *   DEPOSIT_TELEBIRR_NAME=Tsion,Bereket
 * The first one is the account shown to players. Read lazily so tests (and
 * dotenv-loaded env at startup) always see the current values.
 */
function accountList(accounts, names) {
  const a = String(accounts || '').split(',').map((v) => v.trim());
  const n = String(names || '').split(',').map((v) => v.trim());
  return a
    .map((account, i) => ({ account, name: n[i] || (a.length === 1 ? n.join(' ').trim() : '') }))
    .filter((r) => r.account || r.name);
}

function receivers() {
  return {
    telebirr: accountList(
      process.env.DEPOSIT_TELEBIRR_ACCOUNT || '0972449537',
      process.env.DEPOSIT_TELEBIRR_NAME || 'Leul',
    ),
    cbe: accountList(process.env.DEPOSIT_CBE_ACCOUNT || '1000574677487', process.env.DEPOSIT_CBE_NAME || 'SILMA'),
    cbebirr: accountList(process.env.DEPOSIT_CBEBIRR_ACCOUNT, process.env.DEPOSIT_CBEBIRR_NAME),
  };
}

/**
 * Payment destination shown to players. Built from the same env value the
 * verifier compares against, so the number on the deposit screen cannot drift
 * from the account a receipt must be paid to. Returns null when the operator
 * has not configured an account (we never advertise the built-in fallback).
 */
export function getDepositAccounts() {
  const publicAccount = (accountKey, nameKey) => {
    const first = accountList(process.env[accountKey], process.env[nameKey])[0];
    if (!first?.account) return null;
    return { account: first.account, name: first.name || null };
  };

  return {
    telebirr: publicAccount('DEPOSIT_TELEBIRR_ACCOUNT', 'DEPOSIT_TELEBIRR_NAME'),
    cbe: publicAccount('DEPOSIT_CBE_ACCOUNT', 'DEPOSIT_CBE_NAME'),
  };
}

export class ReceiptError extends AppError {
  constructor(message, code = 'invalid_receipt') {
    super(message, 422);
    this.code = code;
  }
}

let fetchImplementation = (...args) => fetch(...args);
let fetchOverridden = false;

export function setReceiptFetchForTests(fn) {
  fetchImplementation = fn || ((...args) => fetch(...args));
  fetchOverridden = Boolean(fn);
}

function cleanUrl(value) {
  return String(value || '')
    .trim()
    .replace(/[)\].,;!]+$/, '');
}

export function extractReceiptLink(input) {
  const text = String(input || '').trim();
  if (!text) throw new ReceiptError('Paste the transaction link from your payment receipt.');

  const url = text.match(/https?:\/\/[^\s<>"']+/i);
  if (url) return cleanUrl(url[0]);

  // A bare Telebirr transaction number is also accepted.
  if (/^[A-Za-z0-9]{8,24}$/.test(text)) {
    return `https://${TELEBIRR_HOST}/receipt/${text.toUpperCase()}`;
  }

  throw new ReceiptError(
    'Paste the full receipt link. For Telebirr you can also enter the transaction number.',
  );
}

export function classifyReceiptLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new ReceiptError('That receipt link is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new ReceiptError('Receipt links must use https.');
  if (url.username || url.password) throw new ReceiptError('That receipt link is not allowed.');

  const host = url.hostname.toLowerCase().replace(/\.$/, '');

  if (host === TELEBIRR_HOST) {
    const parts = url.pathname.split('/').filter(Boolean);
    let reference = null;
    if (parts[0] === 'receipt' && parts[1] && parts[1] !== 'view') reference = parts[1];
    if (parts[0] === 'receipt' && parts[1] === 'view') {
      reference = url.searchParams.get('transactionno') || url.searchParams.get('id');
    }
    if (!reference || !/^[A-Za-z0-9]{6,32}$/.test(reference)) {
      throw new ReceiptError('This Telebirr receipt link does not contain a transaction number.');
    }
    return {
      kind: 'telebirr',
      provider: 'telebirr',
      reference: reference.toUpperCase(),
      url: link,
    };
  }

  if (host === CBE_SHORT_HOST) {
    const token = url.pathname.split('/').filter(Boolean).pop();
    if (!token) throw new ReceiptError('This CBE receipt link is missing its receipt ID.');
    if (token.includes('-')) {
      return { kind: 'cbe-pdf', provider: 'cbe', reference: token, url: link };
    }
    if (!/^[A-Za-z0-9]{8,100}$/.test(token)) {
      throw new ReceiptError('This CBE receipt ID is not valid.');
    }
    return { kind: 'cbe', provider: 'cbe', reference: token, url: link, token };
  }

  if (host === CBE_API_HOST) {
    const token = url.pathname.split('/').filter(Boolean).pop();
    if (!token || !/^[A-Za-z0-9-]{8,100}$/.test(token)) {
      throw new ReceiptError('This CBE receipt API link is not valid.');
    }
    return { kind: 'cbe', provider: 'cbe', reference: token, url: link, token };
  }

  if (host === CBEBIRR_HOST) {
    const tid = url.searchParams.get('TID') || url.searchParams.get('tid');
    if (!tid || !/^[A-Za-z0-9]{6,32}$/.test(tid)) {
      throw new ReceiptError('This CBE Birr receipt link does not contain a transaction number.');
    }
    return {
      kind: 'cbebirr',
      provider: 'cbebirr',
      reference: tid.toUpperCase(),
      url: link,
    };
  }

  if (host === CBE_PDF_HOST) {
    return { kind: 'cbe-pdf', provider: 'cbe', reference: 'CBE-PDF', url: link };
  }

  throw new ReceiptError('Only official Telebirr and CBE receipt links are accepted.');
}

async function fetchPage(url, { accept = 'text/html,application/xhtml+xml' } = {}) {
  let res;
  try {
    res = await fetchImplementation(url, {
      redirect: 'error',
      headers: {
        Accept: accept,
        'User-Agent': 'EthioBingo/1.0 (+receipt verification)',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ReceiptError(`Could not open the receipt link (${err.message}).`, 'fetch_failed');
  }

  if (!res.ok) {
    throw new ReceiptError(`The receipt page returned HTTP ${res.status}.`, 'fetch_failed');
  }
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) {
    throw new ReceiptError('The receipt page is too large.', 'fetch_failed');
  }
  const text = await res.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new ReceiptError('The receipt page is too large.', 'fetch_failed');
  }
  return text;
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function htmlToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(td|th|tr|div|p|li|h[1-6]|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim(),
  );
}


export function parseAmountSantim(value) {
  if (value == null) return 0;
  const cleaned = String(value).replace(/,/g, '');
  const match = cleaned.match(/(\d+(?:\.\d{1,4})?)/);
  if (!match) return 0;
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

function statusIsSuccess(status) {
  if (!status) return false;
  return /(complete|completed|success|successful|paid|approved)/i.test(status);
}

/**
 * Split an HTML page into table rows of plain-text cells. Rows are cut at each
 * <tr>, so nested layout tables do not swallow the rows inside them, and HTML
 * comments (Telebirr ships commented-out rows) are dropped first.
 */
function tableRows(html) {
  const clean = String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  return clean
    .split(/<tr\b[^>]*>/i)
    .slice(1)
    // Cells are cut at each opening <td>: Telebirr's page leaves some cells
    // unclosed (the "transaction status" label), so closing tags can't be trusted.
    .map((segment) =>
      segment
        .split(/<t[dh]\b[^>]*>/i)
        .slice(1)
        .map((cell) => decodeEntities(cell.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()),
    )
    .filter((cells) => cells.length);
}

// Telebirr labels are bilingual ("የከፋይ ስም/Payer Name"); match the English part.
const TELEBIRR_LABELS = {
  payerName: /payer name/i,
  payerPhone: /payer telebirr no/i,
  payerAccountType: /payer account type/i,
  receiverName: /credited party name/i,
  receiverAccount: /credited party (account no|telebirr no)/i,
  status: /transaction status/i,
  invoiceNo: /invoice no|receipt no|transaction no/i,
  paidAt: /payment date|transaction date/i,
  settledAmount: /settled amount/i,
  totalPaid: /total paid amount/i,
  serviceFee: /service fee\s*$/i,
};

function labelOf(cell) {
  if (!cell || cell.length > 80) return null;
  for (const [key, re] of Object.entries(TELEBIRR_LABELS)) if (re.test(cell)) return key;
  return null;
}

/**
 * Read the labelled fields of a Telebirr receipt. Two layouts occur on the
 * same page: "label | value" rows, and a header row (Invoice No. | Payment
 * date | Settled Amount) whose values sit in the row below, column by column.
 */
function telebirrFields(html) {
  const rows = tableRows(html);
  const out = {};
  rows.forEach((cells, r) => {
    const labels = cells.map(labelOf);
    const isHeaderRow = labels.filter(Boolean).length >= 2;
    labels.forEach((key, i) => {
      if (!key || out[key]) return;
      const value = isHeaderRow ? rows[r + 1]?.[i] : cells[i + 1];
      if (value && !labelOf(value)) out[key] = value;
    });
  });
  return out;
}

/**
 * Telebirr prints receipt times as "DD-MM-YYYY HH:mm:ss" in Addis Ababa time
 * (UTC+3). Returns a Date, or null when the value cannot be read.
 */
export function parseReceiptDate(value) {
  const text = String(value || '').trim();
  let m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  let parts;
  if (m) parts = { d: +m[1], mo: +m[2], y: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0) };
  m = !parts && text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) parts = { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0) };
  if (!parts || parts.mo < 1 || parts.mo > 12 || parts.d < 1 || parts.d > 31 || parts.h > 23) return null;
  const date = new Date(Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h - 3, parts.mi, parts.s));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseTelebirrReceipt(html, reference) {
  const f = telebirrFields(html);
  const amountSantim = parseAmountSantim(f.settledAmount || f.totalPaid);
  const paidAtDate = parseReceiptDate(f.paidAt);
  const invoiceNo = f.invoiceNo ? f.invoiceNo.toUpperCase() : null;

  return {
    provider: 'telebirr',
    reference: String(invoiceNo || reference || '').toUpperCase(),
    receiptNo: invoiceNo || reference || null,
    invoiceNo,
    amountSantim,
    totalPaidSantim: parseAmountSantim(f.totalPaid),
    serviceFeeSantim: parseAmountSantim(f.serviceFee),
    currency: 'ETB',
    status: f.status || 'Unknown',
    ok: statusIsSuccess(f.status) && amountSantim > 0,
    payerName: f.payerName || null,
    payerPhone: f.payerPhone || null,
    payerAccountType: f.payerAccountType || null,
    receiverName: f.receiverName || null,
    receiverAccount: f.receiverAccount || null,
    paidAt: f.paidAt || null,
    paidAtIso: paidAtDate ? paidAtDate.toISOString() : null,
    receiptUrl: null,
  };
}

export function parseCbeJson(json, reference) {
  const data = json?.data && typeof json.data === 'object' ? json.data : json;
  if (!data || typeof data !== 'object') throw new ReceiptError('CBE returned an unreadable receipt.');

  const amountRaw =
    data.amountCredited ?? data.amount ?? data.transactionAmount ?? data.creditAmount ?? null;
  const amountSantim = parseAmountSantim(amountRaw);
  const rawStatus = data.status ?? data.transactionStatus ?? null;
  const status = rawStatus ? String(rawStatus) : 'Completed';
  const receiverAccount = data.creditAccountNo || data.creditAccount || null;
  const receiverName = data.creditName || data.creditedPartyName || data.creditAccountName || null;
  const payerName = data.debitName || data.payerName || data.debitAccountName || null;
  const paidAt = data.transactionDate || data.date || data.createdAt || null;

  return {
    provider: 'cbe',
    reference: String(data.id || data.transactionId || data.reference || reference || ''),
    receiptNo: data.id || data.transactionId || reference || null,
    amountSantim,
    currency: String(data.creditCurrency || data.currency || 'ETB').toUpperCase(),
    status,
    // The public transaction-detail endpoint only returns completed receipts,
    // but if it does expose a status, require a successful one.
    ok: amountSantim > 0 && (!rawStatus || statusIsSuccess(status)),
    payerName,
    receiverName,
    receiverAccount,
    paidAt,
    receiptUrl: null,
  };
}

export function parseCbeBirrReceipt(html, reference) {
  const text = htmlToText(html);
  const status = field(text, ['Transaction Status', 'Status']);
  const amountRaw = field(text, ['Amount', 'Total Amount', 'Paid Amount']);
  const amountSantim = parseAmountSantim(amountRaw);
  const receiverName = field(text, ['Credited Party', 'Receiver Name', 'Merchant Name']);
  const receiverAccount = field(text, ['Credited Account', 'Receiver Account', 'Merchant Account']);
  const payerName = field(text, ['Payer Name', 'Customer Name']);
  const paidAt = field(text, ['Transaction Date', 'Payment Date', 'Date']);

  return {
    provider: 'cbebirr',
    reference: String(reference || '').toUpperCase(),
    receiptNo: reference || null,
    amountSantim,
    currency: 'ETB',
    status: status || 'Unknown',
    ok: statusIsSuccess(status) && amountSantim > 0,
    payerName,
    receiverName,
    receiverAccount,
    paidAt,
    receiptUrl: null,
  };
}

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function accountMatches(receiptAccount, expectedAccount) {
  if (!receiptAccount || !expectedAccount) return null;
  const receiptDigits = digits(receiptAccount);
  const expectedDigits = digits(expectedAccount);
  if (!receiptDigits || !expectedDigits) return null;
  if (/[*xX]/.test(String(receiptAccount))) {
    if (receiptDigits.length < 4) return null;
    return expectedDigits.endsWith(receiptDigits.slice(-4));
  }
  return (
    receiptDigits === expectedDigits ||
    receiptDigits.endsWith(expectedDigits) ||
    expectedDigits.endsWith(receiptDigits)
  );
}

function nameMatches(receiptName, expectedName) {
  const normalize = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = normalize(receiptName);
  const b = normalize(expectedName);
  if (!a || !b) return null;
  return a.includes(b) || b.includes(a);
}

/**
 * The receiver must be positively confirmed: every detail the receipt shows
 * (account, name) has to match the platform account, and at least one must be
 * readable. A receipt whose receiver cannot be read is never credited.
 */
function receiverVerdict(receipt) {
  const expected = receivers()[receipt.provider] || [];
  if (!expected.length) {
    return { ok: false, reason: 'No platform account is configured for this payment method.' };
  }
  const shown = [receipt.receiverName, receipt.receiverAccount].filter(Boolean).join(', ') || 'unreadable';
  let mismatch = false;
  for (const account of expected) {
    const accountMatch = accountMatches(receipt.receiverAccount, account.account);
    const nameMatch = nameMatches(receipt.receiverName, account.name);
    if (accountMatch === false || nameMatch === false) {
      mismatch = true;
      continue;
    }
    if (accountMatch === true || nameMatch === true) return { ok: true };
  }
  if (mismatch) return { ok: false, reason: `Paid to a different receiver (receipt shows: ${shown}).` };
  // Nothing readable usually means the page did not load fully: re-check.
  return { ok: false, reason: `Could not confirm the receiver (receipt shows: ${shown}).`, retryable: true };
}

function lastDigits(value, n = 4) {
  const d = digits(value);
  return d.length >= n ? d.slice(-n) : null;
}

/**
 * Detail checks beyond "paid to us and completed". Each failed check adds a
 * reason; `retryable` is true only when every failure could clear up on a
 * later read (page not fully loaded, payment still settling).
 *
 * ctx.user        { phone, createdAt } of the player claiming the deposit
 * ctx.knownPayers payer numbers from this player's earlier approved deposits
 * ctx.submittedAt when the player submitted the receipt (default now)
 * ctx.reference   transaction number taken from the link
 * ctx.settings    platform settings (depositMaxAgeHours, depositPayerCheck, ...)
 */
export function checkReceiptDetails(parsed, ctx = {}) {
  const failures = [];
  const fail = (reason, retryable = false) => failures.push({ reason, retryable });
  const settings = ctx.settings || {};
  const submittedAt = ctx.submittedAt ? new Date(ctx.submittedAt) : new Date();

  if (parsed.currency !== 'ETB') fail(`Receipt currency is ${parsed.currency}, not ETB.`);
  if (!statusIsSuccess(parsed.status)) fail(`The receipt status is "${parsed.status}", not completed.`, true);
  if (!(parsed.amountSantim > 0)) fail('Could not read the amount from this receipt.', true);

  const receiver = receiverVerdict(parsed);
  if (!receiver.ok) fail(receiver.reason, Boolean(receiver.retryable));

  if (parsed.provider === 'telebirr') {
    // The transaction number printed on the receipt must be the one in the link.
    if (!parsed.invoiceNo) {
      fail('Could not read the transaction number on the receipt.', true);
    } else if (ctx.reference && parsed.invoiceNo !== String(ctx.reference).toUpperCase()) {
      fail(`Receipt number ${parsed.invoiceNo} does not match the link (${ctx.reference}).`);
    }

    // When it was paid: not in the future, not too old, not before the player existed.
    const paidAt = parsed.paidAtIso ? new Date(parsed.paidAtIso) : null;
    if (!paidAt) {
      fail('Could not read the payment date on the receipt.', true);
    } else {
      const maxAgeHours = Number(settings.depositMaxAgeHours) || 24;
      if (paidAt.getTime() > submittedAt.getTime() + 10 * 60_000) {
        fail(`Payment date ${parsed.paidAt} is in the future.`);
      } else if (submittedAt.getTime() - paidAt.getTime() > maxAgeHours * 3_600_000) {
        fail(`Paid on ${parsed.paidAt}, more than ${maxAgeHours} hours before it was submitted.`);
      }
      const joined = ctx.user?.createdAt ? new Date(ctx.user.createdAt) : null;
      if (joined && paidAt.getTime() < joined.getTime() - 15 * 60_000) {
        fail(`Paid on ${parsed.paidAt}, before this player's account was created.`);
      }
    }

    // Who paid: the player's registered phone, or a number an admin already
    // approved a deposit from for this player (family, shop, agent). A new
    // number goes to review once; approving it trusts it from then on.
    if (ctx.user && String(settings.depositPayerCheck ?? '1') !== '0') {
      const playerLast4 = lastDigits(ctx.user.phone);
      const known = (ctx.knownPayers || []).map((p) => lastDigits(p)).filter(Boolean);
      const allowed = new Set([playerLast4, ...known].filter(Boolean));
      const payerLast4 = lastDigits(parsed.payerPhone);
      if (!playerLast4 && String(settings.depositRequirePhone) === '1') {
        fail('The player has no registered phone number to match against the payer.');
      } else if (allowed.size && !payerLast4) {
        fail('Could not read the payer telebirr number on the receipt.', true);
      } else if (allowed.size && !allowed.has(payerLast4)) {
        const phoneNote = playerLast4 ? `the player's phone (…${playerLast4})` : 'the player (no registered phone)';
        fail(
          `Paid from telebirr …${payerLast4}, which is not ${phoneNote} or a number they have paid from before. ` +
            'Approving it trusts this number for their future deposits.',
        );
      }
    }
  }

  if (!failures.length) return { ok: true, reason: null, retryable: false };
  return {
    ok: false,
    reason: failures.map((f) => f.reason).join(' '),
    retryable: failures.every((f) => f.retryable),
  };
}

function reviewResult(target, reason, parsed = null, link = target.url, retryable = false) {
  return {
    needsReview: true,
    reason,
    provider: target.provider,
    reference: target.reference,
    receiptUrl: link,
    parsed,
    // Transient failures (provider unreachable, page not settled yet, amount
    // unreadable) are worth re-checking automatically before manual review.
    retryable,
  };
}

function receiptApiKey() {
  return String(process.env.RECEIPT_API_KEY || '').trim();
}

function receiptApiUrl() {
  return String(process.env.RECEIPT_API_URL || 'https://links.et/api/verify').trim();
}

/**
 * Ask a receipt-verification API (default: links.et) to fetch the receipt
 * from inside Ethiopia. Telebirr's receipt host answers only Ethiopian IPs,
 * so a server hosted abroad cannot read it directly. Returns null when the
 * service is unreachable or misconfigured; the caller then tries a direct
 * fetch, which works when the server itself is in Ethiopia.
 */
async function verifyWithReceiptApi(target, doFetch) {
  let res;
  try {
    res = await doFetch(receiptApiUrl(), {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-api-key': receiptApiKey(),
      },
      body: JSON.stringify({ url: target.url }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[receipts] verification API unreachable:', err.message);
    return null;
  }

  if (res.status === 401 || res.status === 403) {
    console.error(`[receipts] verification API rejected the key (HTTP ${res.status})`);
    return null;
  }
  if (!res.ok) {
    console.error(`[receipts] verification API returned HTTP ${res.status}`);
    return null;
  }

  let json;
  try {
    json = await res.json();
  } catch {
    console.error('[receipts] verification API returned non-JSON');
    return null;
  }

  if (!json || json.ok === false) {
    return {
      needsReview: true,
      reason: json?.error || 'The verification service could not confirm this receipt.',
      parsed: json?.receipt ? parseApiReceipt(json, target) : null,
    };
  }

  return { parsed: parseApiReceipt(json, target) };
}

function parseApiReceipt(json, target) {
  const receipt = json?.receipt && typeof json.receipt === 'object' ? json.receipt : {};
  const amountRaw = receipt.settledAmount ?? receipt.totalPaidAmount ?? receipt.amount ?? null;
  const amountSantim = parseAmountSantim(amountRaw);
  const status = receipt.transactionStatus || receipt.status || 'Completed';
  const reference = String(receipt.receiptNo || receipt.reference || target.reference || '').trim();
  const providerKey = String(json?.providerKey || '').toLowerCase();
  const provider = providerKey.includes('telebirr')
    ? 'telebirr'
    : providerKey.includes('cbe')
      ? (providerKey.includes('birr') ? 'cbebirr' : 'cbe')
      : target.provider;

  return {
    provider,
    reference: reference.toUpperCase(),
    receiptNo: reference || null,
    amountSantim,
    currency: 'ETB',
    status,
    ok: statusIsSuccess(status) && amountSantim > 0,
    payerName: receipt.payerName || null,
    receiverName: receipt.creditedPartyName || receipt.receiverName || null,
    receiverAccount: receipt.creditedPartyAccountNo || receipt.receiverAccount || null,
    paidAt: receipt.paymentDate || receipt.paidAt || null,
    receiptUrl: target.url,
  };
}

export async function verifyReceiptLink(rawInput, options = {}) {
  const link = extractReceiptLink(rawInput);
  const target = classifyReceiptLink(link);
  const doFetch = options.fetchImpl || fetchImplementation;
  // Telebirr only answers Ethiopian IPs: when the phone relay is connected it
  // opens the receipt from Ethiopia. Tests inject their own fetch instead.
  const useRelay = !options.fetchImpl && !fetchOverridden && relayOnline();

  if (target.kind === 'cbe-pdf') {
    return reviewResult(
      target,
      'CBE PDF receipts are verified manually. Paste the CBE app share link instead if you have it.',
    );
  }

  try {
    let parsed = null;

    // Telebirr's receipt host answers only Ethiopian IPs, so a server hosted
    // abroad cannot read the page directly. When a verification API key is
    // configured, ask that service to fetch it from Ethiopia first; a direct
    // fetch remains the fallback when the server itself is in Ethiopia.
    if (receiptApiKey()) {
      const viaApi = await verifyWithReceiptApi(target, doFetch);
      if (viaApi?.needsReview) {
        return reviewResult(target, viaApi.reason, viaApi.parsed, target.url, true);
      }
      if (viaApi?.parsed) parsed = viaApi.parsed;
    }

    if (!parsed && target.kind === 'telebirr' && useRelay) {
      const page = await relayFetchText(link, { timeoutMs: options.relayTimeoutMs }).catch((err) => {
        throw new ReceiptError(err.message, 'fetch_failed');
      });
      if (page.status !== 200) {
        throw new ReceiptError(`The receipt page returned HTTP ${page.status} (via relay).`, 'fetch_failed');
      }
      parsed = parseTelebirrReceipt(page.body, target.reference);
    } else if (!parsed && target.kind === 'telebirr' && !options.fetchImpl && !fetchOverridden && relayConfigured()) {
      // The relay is set up but offline: a direct fetch from abroad would only
      // time out, so report it as transient and let the re-check wait.
      throw new ReceiptError('The receipt relay phone is offline.', 'fetch_failed');
    } else if (!parsed && target.kind === 'telebirr') {
      const html = await doFetch(link, {
        redirect: 'error',
        headers: { Accept: 'text/html', 'User-Agent': 'EthioBingo/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }).then(async (res) => {
        if (!res.ok) throw new ReceiptError(`The receipt page returned HTTP ${res.status}.`, 'fetch_failed');
        const text = await res.text();
        if (text.length > MAX_BODY_BYTES) throw new ReceiptError('The receipt page is too large.', 'fetch_failed');
        return text;
      });
      parsed = parseTelebirrReceipt(html, target.reference);
    } else if (!parsed && target.kind === 'cbe') {
      const apiUrl =
        target.url.includes('/api/v1/transactions/public/transaction-detail/') &&
        new URL(target.url).hostname === CBE_API_HOST
          ? target.url
          : `https://${CBE_API_HOST}/api/v1/transactions/public/transaction-detail/${encodeURIComponent(target.token)}`;
      const json = await doFetch(apiUrl, {
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'X-App-ID': CBE_APP_ID,
          'X-App-Version': CBE_APP_VERSION,
          'User-Agent': 'EthioBingo/1.0',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }).then(async (res) => {
        if (res.status === 404) throw new ReceiptError('CBE could not find this receipt.');
        if (!res.ok) throw new ReceiptError(`CBE returned HTTP ${res.status}.`, 'fetch_failed');
        const text = await res.text();
        if (text.length > MAX_BODY_BYTES) throw new ReceiptError('The receipt is too large.', 'fetch_failed');
        try {
          return JSON.parse(text);
        } catch {
          throw new ReceiptError('CBE returned an unreadable receipt.');
        }
      });
      parsed = parseCbeJson(json, target.reference);
    } else if (!parsed) {
      const html = await doFetch(link, {
        redirect: 'error',
        headers: { Accept: 'text/html', 'User-Agent': 'EthioBingo/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }).then(async (res) => {
        if (!res.ok) throw new ReceiptError(`The receipt page returned HTTP ${res.status}.`, 'fetch_failed');
        const text = await res.text();
        if (text.length > MAX_BODY_BYTES) throw new ReceiptError('The receipt page is too large.', 'fetch_failed');
        return text;
      });
      parsed = parseCbeBirrReceipt(html, target.reference);
    }

    if (!parsed.reference) parsed.reference = target.reference;
    parsed.receiptUrl = link;
    parsed.reference = String(parsed.reference).trim();

    // Receiver, status, amount, transaction number, payment date and payer are
    // all checked; anything that fails goes to admin review, never credited.
    const verdict = checkReceiptDetails(parsed, {
      user: options.user,
      knownPayers: options.knownPayers,
      submittedAt: options.submittedAt,
      reference: target.kind === 'telebirr' ? target.reference : null,
      settings: options.settings || getSettings(),
    });
    if (!verdict.ok) return reviewResult(target, verdict.reason, parsed, target.url, verdict.retryable);

    return {
      needsReview: false,
      reason: null,
      provider: parsed.provider,
      reference: parsed.reference,
      receiptUrl: link,
      parsed,
      retryable: false,
    };
  } catch (err) {
    if (err instanceof ReceiptError) {
      if (err.code === 'invalid_receipt') throw err;
      // Network/HTTP failures are transient; other errors are not.
      return reviewResult(target, err.message, null, target.url, err.code === 'fetch_failed');
    }
    // Anything unexpected here is almost always network/DNS/timeout related.
    return reviewResult(
      target,
      'The receipt could not be verified automatically.',
      null,
      target.url,
      true,
    );
  }
}

export function hashReceiptLink(link) {
  return `URL-${crypto.createHash('sha256').update(String(link)).digest('hex').slice(0, 20)}`;
}
