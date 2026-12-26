// Dynamic capture probability engine for the Fish game.
//
// P(kill) = (RTP x table state allowance) / total prize multiplier.
// Because the chance is win-back % divided by the prize multiplier, every
// shot has the same expected return. Big prizes are rarer, small prizes are
// more common. The table state allowance nudges the actual payout ratio back
// toward the target over time.
//
// The stability slider (volatility) changes how strong and how wide that
// correction is. Lower = tighter correction, smoother returns. Higher =
// looser correction, bigger swings. Long-run return stays near the set RTP.

import { getFishSettings, loadFishSettings } from './settings.js';

const CACHE_MS = 5000;
const WINDOW_MS = 60_000;

let cached = { rtp: 0.92, volatility: 1.0, at: 0 };

// Rolling window: bets and wins within the last WINDOW_MS.
let window = { bets: 0, wins: 0, startedAt: Date.now() };

function getRtp() {
  return cached.rtp;
}

function getVolatility() {
  return cached.volatility;
}

async function loadRtp(force = false) {
  if (!force && Date.now() - cached.at < CACHE_MS) return cached.rtp;
  try {
    const settings = await loadFishSettings();
    cached = {
      rtp: Number.isFinite(settings.rtp) ? settings.rtp : 0.92,
      volatility: Number.isFinite(settings.volatility) ? settings.volatility : 1.0,
      at: Date.now(),
    };
  } catch (err) {
    console.error('[fish/rng] failed to read settings:', err.message);
    cached.at = Date.now();
  }
  return cached.rtp;
}

function recordBet(amount) {
  window.bets += amount;
  maybeResetWindow();
}

function recordWin(amount) {
  window.wins += amount;
  maybeResetWindow();
}

function maybeResetWindow() {
  const now = Date.now();
  if (now - window.startedAt >= WINDOW_MS) {
    window = { bets: 0, wins: 0, startedAt: now };
  }
}

// Table-state allowance: when the table is paying more than the target, the
// allowance drops and fish are a little harder to catch; when it is paying
// less, the allowance rises. Stability changes the gain and the allowed band.
function getTableStateAllowance() {
  if (window.bets < 500) return 1.0;
  const currentRtp = window.wins / window.bets;
  const rtp = cached.rtp;
  const deviation = currentRtp - rtp;
  const vol = Math.max(0.5, Math.min(3.0, cached.volatility || 1.0));
  const root = Math.sqrt(vol);
  const gain = 2 / root;
  const band = 0.10 * root;
  const allowance = 1.0 - deviation * gain;
  return Math.max(1.0 - band, Math.min(1.0 + band, allowance));
}

// Get a fish's effective payout multiplier.
// Boss types roll a random multiplier within their range on capture.
function resolveEffectiveMult(fishType) {
  if (fishType.multMin != null && fishType.multMax != null) {
    const logMin = Math.log(fishType.multMin);
    const logMax = Math.log(fishType.multMax);
    const roll = Math.exp(logMin + Math.random() * (logMax - logMin));
    return Math.round(roll);
  }
  return fishType.mult;
}

// The main kill check. `totalMult` is everything this hit will pay if it
// kills, as a multiple of the bet. The settings cache is loaded at startup,
// refreshed in the background and reloaded on an admin change, so a hit does
// not wait for a database read.
function rollKill(totalMult) {
  const allowance = getTableStateAllowance();
  const p = Math.min(1.0, (cached.rtp * allowance) / totalMult);
  return Math.random() < p;
}

function captureProbability(mult, rtp, allowance = 1.0) {
  return Math.min(1.0, (rtp * allowance) / mult);
}

function invalidateRtpCache() {
  cached.at = 0;
}

function resetWindow() {
  window = { bets: 0, wins: 0, startedAt: Date.now() };
}

export {
  getRtp,
  getVolatility,
  loadRtp,
  rollKill,
  recordBet,
  recordWin,
  getTableStateAllowance,
  resolveEffectiveMult,
  captureProbability,
  invalidateRtpCache,
  resetWindow,
  getFishSettings,
};
