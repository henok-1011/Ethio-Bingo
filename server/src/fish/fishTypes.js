// Fish table for the reef table.
//
//   tier     'small' | 'mid' | 'big' | 'boss' | 'special'
//   mult     payout odds (bet x mult). Whole numbers only, so payouts stay whole.
//   radius   rough hit circle in world pixels (world is 1600x900)
//   len/wid  size of the picture along and across the swim direction
//   cross    [min, max] ms to cross the full width of the table
//   weight   share of normal spawns (0 = only spawned by a timer)
//   school   [min, max] group size when the fish spawns as a school
//   aoe      number of nearby fish caught together with this one (special fish)
//   multMin/multMax  the prize is rolled in this range (boss fish)

const FISH_TYPES = {
  // ---- SMALL: many, fast, low odds ----
  stripe:    { key: 'stripe',    name: 'Striped Fish',  tier: 'small', mult: 2,  radius: 26, len: 114, wid: 48,  cross: [6600, 9400],   weight: 22, school: [4, 8] },
  butterfly: { key: 'butterfly', name: 'Butterflyfish', tier: 'small', mult: 3,  radius: 34, len: 96,  wid: 80,  cross: [7200, 9900],   weight: 16, school: [3, 6] },
  clown:     { key: 'clown',     name: 'Clownfish',     tier: 'small', mult: 4,  radius: 34, len: 122, wid: 70,  cross: [7200, 10500],  weight: 14, school: [3, 5] },
  tang:      { key: 'tang',      name: 'Blue Tang',     tier: 'small', mult: 5,  radius: 38, len: 130, wid: 80,  cross: [7700, 11000],  weight: 12, school: [2, 4] },

  // ---- MID ----
  angel:     { key: 'angel',     name: 'Angelfish',     tier: 'mid',   mult: 6,  radius: 46, len: 140, wid: 106, cross: [8800, 12100],  weight: 10, school: [2, 3] },
  puffer:    { key: 'puffer',    name: 'Pufferfish',    tier: 'mid',   mult: 8,  radius: 44, len: 120, wid: 94,  cross: [9900, 13800],  weight: 8 },
  parrot:    { key: 'parrot',    name: 'Parrotfish',    tier: 'mid',   mult: 10, radius: 48, len: 188, wid: 90,  cross: [9900, 13800],  weight: 7 },

  // ---- BIG ----
  turtle:    { key: 'turtle',    name: 'Sea Turtle',    tier: 'big',   mult: 15, radius: 62, len: 158, wid: 184, cross: [12100, 16500],  weight: 5 },
  ray:       { key: 'ray',       name: 'Manta Ray',     tier: 'big',   mult: 20, radius: 78, len: 298, wid: 206, cross: [12100, 16500],  weight: 4 },
  shark:     { key: 'shark',     name: 'White Shark',   tier: 'big',   mult: 40, radius: 76, len: 320, wid: 146, cross: [13200, 18700], weight: 2.2 },

  // ---- BOSS: spawned by a timer, prize rolled on capture ----
  golden:    { key: 'golden',    name: 'Golden Fish',   tier: 'boss',  mult: 150, multMin: 80, multMax: 300, radius: 112, len: 418, wid: 230, cross: [20900, 26400], weight: 0 },

  // ---- SPECIAL: catches nearby or whole-table fish (spawned by a timer) ----
  crab:      { key: 'crab',      name: 'Bomb Crab',     tier: 'special', mult: 12, radius: 54, len: 154, wid: 138, cross: [11000, 14300], weight: 0, aoe: 5 },
  jelly:     { key: 'jelly',     name: 'Thunder Jelly', tier: 'special', mult: 10, radius: 52, len: 172, wid: 144, cross: [11000, 14300], weight: 0, aoe: 7 },
  miki:      {
    key: 'miki', name: 'Miki Bomb', tier: 'special', mult: 15,
    radius: 54, len: 146, wid: 152, cross: [20000, 26000], weight: 0,
    aoe: 999, wholeTable: true, chainScale: 0.45, killScale: 0.42, minKillMult: 200,
  },
};

for (const t of Object.values(FISH_TYPES)) {
  if (t.aoe == null) t.aoe = 0;
  if (t.wholeTable == null) t.wholeTable = false;
}

const AOE_RANGE = 360; // special fish only catch fish inside this distance

const SPAWN_POOL = Object.values(FISH_TYPES).filter((t) => t.weight > 0);
const TOTAL_WEIGHT = SPAWN_POOL.reduce((s, t) => s + t.weight, 0);

function randomFishType() {
  let r = Math.random() * TOTAL_WEIGHT;
  for (const t of SPAWN_POOL) {
    r -= t.weight;
    if (r <= 0) return t;
  }
  return SPAWN_POOL[0];
}

const BOSSES = Object.values(FISH_TYPES).filter((t) => t.tier === 'boss');
function randomBossType() {
  return BOSSES[Math.floor(Math.random() * BOSSES.length)];
}

const SPECIALS = Object.values(FISH_TYPES).filter((t) => t.tier === 'special');
const REGULAR_SPECIALS = SPECIALS.filter((t) => !t.wholeTable);
function randomSpecialType() {
  const pool = REGULAR_SPECIALS.length ? REGULAR_SPECIALS : SPECIALS;
  return pool[Math.floor(Math.random() * pool.length)];
}

// For special fish: closest normal fish inside AOE_RANGE, or every live normal
// fish on screen when `wholeTable` is true. Boss and special fish are never
// chain targets, so one shot cannot pay an unlimited amount.
function findChainTargets(fishes, source, count, wholeTable = false) {
  const out = [];
  for (const f of fishes) {
    if (f.dead || f.id === source.id || !f.pos) continue;
    const tier = FISH_TYPES[f.type].tier;
    if (tier === 'boss' || tier === 'special') continue;
    const dist = Math.hypot(f.pos.x - source.pos.x, f.pos.y - source.pos.y);
    if (wholeTable || dist <= AOE_RANGE) out.push({ f, dist });
  }
  out.sort((a, b) => a.dist - b.dist);
  return (wholeTable ? out : out.slice(0, count)).map((s) => s.f);
}

// Resolve payout multipliers and kill difficulty for a hit (used by rooms + tests).
// For discounted hard-margin bombs (`chainScale` / `killScale` / `minKillMult`),
// the table payout multiplier is strictly less than the raw full-table sum,
// while kill difficulty is rolled against at least the full table risk + hardness.
function resolveSpecialOutcome(fishType, ownMult, targets) {
  const chainScale = fishType && fishType.chainScale != null ? fishType.chainScale : 1;
  let rawChainMult = 0;
  let paidChainMult = 0;
  const targetMults = [];
  for (const t of targets) {
    const base = t.ref ? t.ref.mult : t.mult;
    rawChainMult += base;
    const paid = chainScale < 1 ? Math.max(1, Math.floor(base * chainScale)) : base;
    paidChainMult += paid;
    targetMults.push(paid);
  }
  const rawTotalMult = ownMult + rawChainMult;
  const totalMult = ownMult + paidChainMult;
  const minKill = (fishType && fishType.minKillMult) || 0;
  const killScale = fishType && fishType.killScale > 0 ? fishType.killScale : 1;
  const baseHard = Math.max(minKill, rawTotalMult);
  const killMult = killScale < 1 || minKill > totalMult
    ? Math.max(totalMult, Math.round(baseHard / killScale))
    : totalMult;
  return { rawTotalMult, totalMult, killMult, targetMults };
}

export {
  FISH_TYPES,
  BOSSES,
  SPECIALS,
  AOE_RANGE,
  randomFishType,
  randomBossType,
  randomSpecialType,
  findChainTargets,
  resolveSpecialOutcome,
};
