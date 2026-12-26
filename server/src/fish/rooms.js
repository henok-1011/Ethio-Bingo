// Server-authoritative game rooms.
//
// The server owns the fish, the bets and every payout. The client draws the
// table, moves bullets and reports "this shot touched this fish"; the server
// then checks the claim, rolls the capture and moves the points.

import { prisma } from '../db.js';
import { verifyToken } from '../auth.js';
import {
  FISH_TYPES,
  randomFishType,
  randomBossType,
  randomSpecialType,
  findChainTargets,
  resolveSpecialOutcome,
} from './fishTypes.js';
import {
  WORLD,
  HALF_X,
  HALF_Y,
  CANNON,
  CANNONS,
  BULLET_SPEED,
  randomPath,
  straightPath,
  offsetPath,
  pathLength,
  pointAt,
  localOf,
  onShooterScreen,
  sanitizeBounds,
  checkBouncedRay,
  rand,
  pick,
} from './paths.js';
import * as rng from './rng.js';
import {
  FISH_CREDIT_IN_POINTS,
  FISH_CREDIT_OUT_POINTS,
  fishDisplayName,
  creditFishIn,
  creditFishOut,
  acquireFishSession,
  releaseFishSession,
  sessionBet,
  sessionWin,
  sessionRefund,
  flushAllFishSessions,
  getLiveFishPoints,
} from './wallet.js';

const BETS = [1, 2, 5, 10, 20, 50, 100];
const TARGET_FISH = 56; // fish kept on the table
const TICK_MS = 250;
const MAX_GROUPS_PER_TICK = 2; // how fast the table refills
const BOSS_EVERY_MS = [45000, 80000];
const SPECIAL_EVERY_MS = [16000, 30000];
const MIKI_FIRST_MS = envRange('MIKI_FIRST_MS', [100000, 150000]);
const MIKI_EVERY_MS = envRange('MIKI_EVERY_MS', [180000, 270000]);
const WAVE_EVERY_MS = [55000, 90000];
// A wide phone screen shows more water beside the 1600 x 900 table (the
// client adds up to ~320 world px on each side). Fish start this far outside
// the table, so they swim in from the screen edge and never pop into view.
const SPAWN_EXTRA = 280;
// Wave wash: a big wave clears every fish, then a new wave swims in. It is a
// long game, so the wash is rare: the first after 2.5-3.5 minutes, then every
// 5-7 minutes at level 1. The level goes 1 -> 2 -> 3 -> 1. Every level can
// bring every fish type; a higher level only changes how often each tier
// comes. Higher levels have a shorter round (the next wash comes sooner), so
// the level 3 Golden Fish round is short and the level 1 round is the longest.
function envRange(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? [v, v] : def;
}
const WASH_FIRST_MS = envRange('WASH_FIRST_MS', [150000, 210000]);
const WASH_EVERY_MS = envRange('WASH_EVERY_MS', [300000, 420000]);
const WASH_MS = 3600; // slow wave sweep time; new fish enter after it
const WASH_LEVELS = [
  { level: 1, sub: 'Level 1 · Fresh fish are here' },
  { level: 2, sub: 'Level 2 · Big fish are here' },
  { level: 3, sub: 'Level 3 · Boss fish are here' },
];
// Part of WASH_EVERY_MS that a round lasts, by its wash level. Level 1 is the
// longest round; level 3 (big fish and the Golden Fish) is the shortest.
const WASH_LEVEL_WAIT = { 1: 1, 2: 0.6, 3: 0.35 };
function washRoundMs(level) {
  const k = WASH_LEVEL_WAIT[level] || 1;
  return Math.round(rand(WASH_EVERY_MS[0], WASH_EVERY_MS[1]) * k);
}
// How often each tier comes at each wash level (all types still can come).
const WASH_BOOST = {
  1: { small: 2.2, mid: 1.3, big: 0.5, special: 0.3, boss: 0.1 },
  2: { small: 0.8, mid: 1.8, big: 2.4, special: 0.8, boss: 0.5 },
  3: { small: 0.5, mid: 1.1, big: 3.2, special: 1.5, boss: 2.5 },
};
// Old wave swimming speed: 1900 world px in 10500 ms.
const WAVE_SPEED = (1600 + 300) / 10500;
const SHOT_TOKEN_REFILL_MS = 135; // sustained cap above 160 ms client cadence
const SHOT_TOKEN_BURST = 6;       // allows short mobile TCP/frame jitter bursts without dropping shots
const SHOT_TTL_MS = 20000; // bullets bounce off walls until they hit a fish (safety cap 20 s)
const MAX_LAG_REWIND_MS = 1200; // longest phone-to-server delay a hit can correct for
const MAX_PENDING_SHOTS = 100;
const FIRE_INTERVAL_MS = 160; // what the client uses for hold-to-fire
const MAX_BULLETS = 30; // bullets one player may have in flight
const MAX_SEATS = 4; // the player at the bottom centre plus up to 3 players on the other sides
// Shared tables (private code and random quick-play) stay open this long
// with no players. TABLE_GRACE_MS can shorten it for tests.
const CODE_GRACE_MS = (() => {
  const v = Number(process.env.TABLE_GRACE_MS);
  return Number.isFinite(v) && v > 0 ? v : 120000;
})();

// Fish credit comes only from the player's shared account. There is no free
// refill and no separate Fish signup bonus.
const FREE_REFILL = false;

const rooms = new Map();
let ioRef = null;
let rtpTimer = null;

// ---------- Room lifecycle ----------

function createRoom(id, mode = 'solo', code = null) {
  const now = Date.now();
  const room = {
    id,
    mode, // 'solo' | 'random' (quick play) | 'code' (private table)
    code,
    sockets: new Set(),
    emptyTimer: null,
    fishes: new Map(),
    nextFishId: 1,
    nextBossAt: now + rand(25000, 45000), // first boss comes early
    nextSpecialAt: now + rand(8000, 16000),
    nextMikiAt: now + rand(MIKI_FIRST_MS[0], MIKI_FIRST_MS[1]),
    nextWaveAt: now + rand(WAVE_EVERY_MS[0], WAVE_EVERY_MS[1]),
    nextWashAt: now + rand(WASH_FIRST_MS[0], WASH_FIRST_MS[1]),
    washRound: 0,
    waveLevel: 0,
    washUntil: 0,
    timer: null,
  };
  room.timer = setInterval(() => tick(room), TICK_MS);
  // Start with a full table, fish already part of the way along their paths.
  let guard = 0;
  while (room.fishes.size < TARGET_FISH && guard++ < 60) {
    spawnGroup(room, null, rand(0.12, 0.7));
  }
  rooms.set(id, room);
  return room;
}

function destroyRoom(room) {
  clearInterval(room.timer);
  if (room.emptyTimer) clearTimeout(room.emptyTimer);
  room.emptyTimer = null;
  rooms.delete(room.id);
  forgetTable(room);
}

// ---------- Saved shared tables ----------
// Private code tables and random quick-play tables are kept in the database,
// so a server restart does not close them. Sockets and fish are not saved:
// the table spawns new fish, and the players come back with the saved code.

function startEmptyTimer(room) {
  if (room.emptyTimer) return;
  room.emptyTimer = setTimeout(() => {
    room.emptyTimer = null;
    if (room.sockets.size === 0) destroyRoom(room);
  }, CODE_GRACE_MS);
}

function seatedPlayers(room) {
  const list = [];
  if (!ioRef) return list;
  for (const sid of room.sockets) {
    const s = ioRef.sockets.get(sid);
    if (s && s.data.user) list.push({ id: s.data.user.id, username: s.data.user.username });
  }
  return list;
}

function isShared(room) {
  return room.mode === 'code' || room.mode === 'random';
}

function rememberTable(room) {
  if (!isShared(room) || !room.code) return;
  const seats = JSON.stringify(seatedPlayers(room));
  prisma.fishLiveTable.upsert({
    where: { id: room.id },
    update: { seats },
    create: { id: room.id, code: room.code, seats },
  }).catch((err) => console.error('[fish] save table error:', err));
}

function forgetTable(room) {
  if (!isShared(room) || !room.code) return;
  prisma.fishLiveTable.deleteMany({ where: { id: room.id } })
    .catch((err) => console.error('[fish] forget table error:', err));
}

async function restoreCodeTables() {
  try {
    const rows = await prisma.fishLiveTable.findMany();
    for (const row of rows) {
      if (!row.code || rooms.has(row.id)) continue;
      let mode;
      if (String(row.id).startsWith('random:')) mode = 'random';
      else if (String(row.id).startsWith('code:')) mode = 'code';
      else continue;
      let count = 0;
      try {
        count = JSON.parse(row.seats || '[]').length;
      } catch { count = 0; }
      const room = createRoom(row.id, mode, row.code);
      // Nobody is connected yet. Close the table if the players do not return.
      startEmptyTimer(room);
      console.log(`[game] restored ${mode === 'random' ? 'random' : 'code'} table ${row.code} (${count} players)`);
    }
  } catch (err) {
    console.error('[game] restore tables error:', err);
  }
}

// ---------- Shared tables ----------

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function makeCode() {
  for (let tries = 0; tries < 200; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    let used = false;
    for (const r of rooms.values()) if (r.code === code) { used = true; break; }
    if (!used) return code;
  }
  return null;
}

function playerNames(room) {
  const names = [];
  if (!ioRef) return names;
  for (const sid of room.sockets) {
    const s = ioRef.sockets.get(sid);
    if (s && s.data.user) names.push(s.data.user.username);
  }
  return names;
}

function seatWire(room) {
  return {
    mode: room.mode,
    // Shared tables (private code and random) both have a code, so a player
    // can come back to the exact same table after a reload or restart.
    code: room.mode === 'solo' ? null : room.code,
    players: playerNames(room),
    // Who sits in which seat, with their points, bet and last win. The client
    // draws the other players' side stations from this list.
    seats: seatList(room),
    maxSeats: room.mode === 'solo' ? 1 : MAX_SEATS,
  };
}

// The seat and cannon of the socket that gets this message. In their own
// view every player is at the bottom centre of the table.
function ownWire(socket) {
  const seat = typeof socket.data.seat === 'number' ? socket.data.seat : 0;
  return { seat, cannon: CANNON };
}

function tableWire(room, socket) {
  return { ...seatWire(room), ...ownWire(socket), fishes: [...room.fishes.values()].map(fishWire) };
}

function seatList(room) {
  const list = [];
  if (!ioRef) return list;
  for (const sid of room.sockets) {
    const s = ioRef.sockets.get(sid);
    if (s && s.data.user) {
      list.push({
        name: s.data.user.username,
        seat: s.data.seat,
        points: Number(s.data.points || 0),
        bet: Number(s.data.bet || 1),
        win: Number(s.data.win || 0),
      });
    }
  }
  list.sort((a, b) => a.seat - b.seat);
  return list;
}

// One player's live points, bet and last win. It goes to everyone at the
// table so the other stations show the right numbers.
function playerWire(socket) {
  return {
    name: socket.data.user.username,
    seat: socket.data.seat,
    points: Number(socket.data.points || 0),
    bet: Number(socket.data.bet || 1),
    win: Number(socket.data.win || 0),
  };
}

function broadcastPlayer(socket) {
  const room = socket.data.room;
  if (!ioRef || !room || !socket.data.user) return;
  ioRef.to(room.id).emit('player', playerWire(socket));
}

function usedSeats(room) {
  const used = new Set();
  if (!ioRef) return used;
  for (const sid of room.sockets) {
    const s = ioRef.sockets.get(sid);
    if (s && typeof s.data.seat === 'number') used.add(s.data.seat);
  }
  return used;
}

// Seats are given out in this order: 0 = bottom, 2 = top (opposite),
// 1 = left, 3 = right. So two players face each other across the table.
const SEAT_ORDER = [0, 2, 1, 3];

// First free seat in SEAT_ORDER, or null when the table is full.
function freeSeat(room) {
  if (room.mode === 'solo') return 0;
  const used = usedSeats(room);
  for (const i of SEAT_ORDER) if (!used.has(i)) return i;
  return null;
}

function seatAck(room, socket) {
  return { ok: true, ...seatWire(room), ...ownWire(socket) };
}

function broadcastSeat(room) {
  if (!ioRef || room.mode === 'solo') return;
  ioRef.to(room.id).emit('seat', seatWire(room));
}

// Take the socket out of its table. An empty table is closed at once.
function leaveCurrentRoom(socket) {
  const room = socket.data.room;
  if (!room) return;
  room.sockets.delete(socket.id);
  socket.leave(room.id);
  socket.data.room = null;
  socket.data.roomId = null;
  socket.data.seat = null;
  if (room.sockets.size === 0) {
    // A shared table waits a short time for its players to come back.
    if (isShared(room)) {
      rememberTable(room);
      startEmptyTimer(room);
    } else {
      destroyRoom(room);
    }
    return;
  }
  rememberTable(room);
  broadcastSeat(room);
  if (room.mode !== 'solo' && socket.data.user) {
    ioRef.to(room.id).emit('tableMsg', { text: `${socket.data.user.username} left the table` });
  }
}

function placeInRoom(socket, room) {
  if (room.emptyTimer) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = null;
  }
  socket.data.seat = freeSeat(room);
  if (socket.data.seat === null) socket.data.seat = 0;
  socket.join(room.id);
  socket.data.room = room;
  socket.data.roomId = room.id;
  room.sockets.add(socket.id);
  rememberTable(room);
  socket.emit('table', tableWire(room, socket));
  broadcastSeat(room);
}

// Switch table: solo, quick play (random table), private table create/join.
function joinTable(socket, msg, cb) {
  const user = socket.data.user;
  const mode = msg && msg.mode;
  const cur = socket.data.room;
  try {
    if (mode === 'solo') {
      if (cur && cur.mode === 'solo') return cb(seatAck(cur, socket));
      leaveCurrentRoom(socket);
      const room = createRoom(`solo:${user.id}:${socket.id}`, 'solo');
      placeInRoom(socket, room);
      return cb(seatAck(room, socket));
    }

    if (mode === 'random') {
      // With a code, first try to return to that exact random table (after a
      // reload or server restart). If it is gone or full, fall through to
      // normal quick play: join the fullest open table or open a new one.
      const wantCode = msg && typeof msg.code === 'string' ? msg.code.toUpperCase() : '';
      if (cur && cur.mode === 'random' && (!wantCode || cur.code === wantCode)) {
        return cb(seatAck(cur, socket));
      }
      if (wantCode) {
        let old = null;
        for (const r of rooms.values()) {
          if (r.mode === 'random' && r.code === wantCode) { old = r; break; }
        }
        if (old) {
          if (old === cur) return cb(seatAck(old, socket));
          for (const sid of old.sockets) {
            const s = ioRef.sockets.get(sid);
            if (s && s.data.user && s.data.user.id === user.id) {
              return cb({ error: 'You are already at this table.' });
            }
          }
          if (old.sockets.size < MAX_SEATS) {
            leaveCurrentRoom(socket);
            placeInRoom(socket, old);
            ioRef.to(old.id).emit('tableMsg', { text: `${user.username} joined the table` });
            return cb(seatAck(old, socket));
          }
        }
      }
      leaveCurrentRoom(socket);
      let target = null;
      for (const r of rooms.values()) {
        if (r.mode !== 'random' || r.sockets.size === 0 || r.sockets.size >= MAX_SEATS) continue;
        if (!target || r.sockets.size > target.sockets.size) target = r;
      }
      if (!target) {
        const code = makeCode();
        target = code
          ? createRoom(`random:${code}`, 'random', code)
          : createRoom(`solo:${user.id}:${socket.id}`, 'solo');
      }
      placeInRoom(socket, target);
      if (target.mode === 'random') {
        ioRef.to(target.id).emit('tableMsg', { text: `${user.username} joined the table` });
      }
      return cb(seatAck(target, socket));
    }

    if (mode === 'create') {
      if (cur && cur.mode === 'code') return cb(seatAck(cur, socket));
      const code = makeCode();
      if (!code) return cb({ error: 'Could not make a table. Try again.' });
      leaveCurrentRoom(socket);
      const room = createRoom(`code:${code}`, 'code', code);
      placeInRoom(socket, room);
      return cb(seatAck(room, socket));
    }

    if (mode === 'join') {
      const code = String((msg && msg.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length !== 4) return cb({ error: 'Enter the 4-letter table code.' });
      let target = null;
      for (const r of rooms.values()) {
        if (r.mode === 'code' && r.code === code) { target = r; break; }
      }
      if (!target) return cb({ error: 'Table not found. Check the code.' });
      if (target === cur) return cb(seatAck(target, socket));
      if (target.sockets.size >= MAX_SEATS) return cb({ error: 'This table is full.' });
      for (const sid of target.sockets) {
        const s = ioRef.sockets.get(sid);
        if (s && s.data.user && s.data.user.id === user.id) {
          return cb({ error: 'You are already at this table.' });
        }
      }
      leaveCurrentRoom(socket);
      placeInRoom(socket, target);
      ioRef.to(target.id).emit('tableMsg', { text: `${user.username} joined the table` });
      return cb(seatAck(target, socket));
    }

    return cb({ error: 'Bad table request' });
  } catch (err) {
    console.error('[game] join error:', err);
    return cb({ error: 'Server error' });
  }
}

function addFish(room, type, path, duration, delayMs = 0, startProgress = 0) {
  const fish = {
    id: room.nextFishId++,
    type: type.key,
    tier: type.tier,
    mult: type.mult,
    multMin: type.multMin || null,
    multMax: type.multMax || null,
    radius: type.radius,
    path,
    duration,
    born: Date.now() + delayMs - startProgress * duration,
    dead: false,
  };
  room.fishes.set(fish.id, fish);
  if (ioRef) ioRef.to(room.id).emit('spawn', fishWire(fish));
  return fish;
}

// Fish keep the same speed on long and short paths.
function durationFor(type, path) {
  const base = rand(type.cross[0], type.cross[1]);
  return Math.round((base * pathLength(path)) / (WORLD.w + 280));
}

// Pick a fish for the current wave level. Every fish can come at every
// level; the tier boost only changes how often each tier comes.
function randomLevelFishType(level) {
  const boost = WASH_BOOST[level] || WASH_BOOST[1];
  const pool = [];
  let total = 0;
  for (const t of Object.values(FISH_TYPES)) {
    if (t.wholeTable) continue; // Miki Bomb comes only from its rare event timer
    const base = t.weight > 0 ? t.weight : (t.tier === 'boss' ? 4 : 3);
    const w = base * (boost[t.tier] || 0);
    if (w > 0) {
      pool.push([t, w]);
      total += w;
    }
  }
  let r = Math.random() * total;
  for (const [t, w] of pool) {
    r -= w;
    if (r <= 0) return t;
  }
  return FISH_TYPES.stripe;
}

// Spawn one fish, or a school of the same fish in a line or a V shape.
// startDelayMs holds the whole group back (used after a wave wash).
function spawnGroup(room, forcedType = null, startProgress = 0, startDelayMs = 0, allowSchool = true) {
  const type = forcedType || (room.waveLevel ? randomLevelFishType(room.waveLevel) : randomFishType());
  const baseMargin = SPAWN_EXTRA + type.len * 0.6 + 40;

  if (allowSchool && type.school && Math.random() < 0.62) {
    const n = Math.round(rand(type.school[0], type.school[1]));
    const inLine = Math.random() < 0.5;
    const maxLateral = inLine ? 0 : Math.ceil((n - 1) / 2) * type.wid * 1.2;
    const path = randomPath(baseMargin + maxLateral);
    const duration = durationFor(type, path);
    const speed = pathLength(path) / duration; // px per ms
    // Unit vector across the swim direction, for V-shape offsets.
    const dx = path.p3.x - path.p0.x;
    const dy = path.p3.y - path.p0.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    for (let i = 0; i < n; i++) {
      if (inLine) {
        addFish(room, type, path, duration, startDelayMs + (i * type.len * 1.12) / speed, startProgress);
      } else {
        const row = Math.ceil(i / 2);
        const side = i % 2 === 1 ? 1 : -1;
        const lateral = side * row * type.wid * 1.2;
        addFish(room, type, offsetPath(path, nx * lateral, ny * lateral), duration, startDelayMs + (row * type.len * 0.8) / speed, startProgress);
      }
    }
    return n;
  }

  const path = randomPath(baseMargin);
  addFish(room, type, path, durationFor(type, path), startDelayMs, startProgress);
  return 1;
}

// A "fish wave": lanes of small fish march across the whole screen together,
// so the fish come in from off-screen and leave off-screen in every player's
// turned view.
function spawnWave(room) {
  const fromLeft = Math.random() < 0.5;
  const laneTypes = ['stripe', 'butterfly', 'clown', 'tang', 'angel'];
  const ys = [180, 330, 480, 630];
  const margin = SPAWN_EXTRA + 160;
  const span = WORLD.w + margin * 2;
  // Keep the old wave speed, even though the lanes start further out.
  const duration = Math.round(span / WAVE_SPEED);
  const speed = span / duration;
  for (const y of ys) {
    const type = FISH_TYPES[pick(laneTypes)];
    const path = straightPath(y + rand(-20, 20), fromLeft, margin);
    const gap = type.len * 1.25;
    for (let i = 0; i < 9; i++) {
      addFish(room, type, path, duration, (i * gap) / speed, 0);
    }
  }
  ioRef.to(room.id).emit('wave', {});
}

// ---------- Wave wash ----------

// The fish of the next level swim in from all sides on curved paths, like the
// normal fish, and can include every fish type. Higher levels only make mid,
// big, special and boss fish come more often.
function spawnWashWave(room, level, delayMs) {
  const count = level === 1 ? 30 : level === 2 ? 28 : 24;
  for (let i = 0; i < count; i++) {
    const type = randomLevelFishType(level);
    // One fish at a time, from all sides on curved paths (no school lanes).
    spawnGroup(room, type, 0, delayMs + i * 150 + rand(0, 120), false);
  }
  if (level === 3) {
    // A boss wave always has at least one boss and one special fish.
    spawnGroup(room, FISH_TYPES.golden, 0, delayMs + 500, false);
    spawnGroup(room, randomSpecialType(), 0, delayMs + 1200, false);
  }
}

// A big wave washes every fish off the table. Then the next level swims in.
function washRoom(room, now) {
  room.washRound += 1;
  const lvl = WASH_LEVELS[(room.washRound - 1) % WASH_LEVELS.length];
  room.waveLevel = lvl.level;
  for (const fish of room.fishes.values()) fish.dead = true;
  room.fishes.clear();
  room.washUntil = now + WASH_MS;
  // A higher level round is shorter: the next wash comes sooner.
  room.nextWashAt = now + washRoundMs(lvl.level);
  // Keep the other timed events away from the wash, so the new wave is clear.
  room.nextWaveAt = Math.max(room.nextWaveAt, now + WASH_MS + rand(6000, 12000));
  room.nextBossAt = Math.max(room.nextBossAt, now + WASH_MS + rand(20000, 35000));
  room.nextSpecialAt = Math.max(room.nextSpecialAt, now + WASH_MS + rand(8000, 14000));
  room.nextMikiAt = Math.max(room.nextMikiAt, now + WASH_MS + rand(35000, 65000));
  ioRef.to(room.id).emit('wash', { level: lvl.level, sub: lvl.sub, round: room.washRound });
  spawnWashWave(room, lvl.level, WASH_MS + 120);
}

function fishWire(f) {
  return {
    id: f.id,
    type: f.type,
    tier: f.tier,
    mult: f.mult,
    multMin: f.multMin,
    multMax: f.multMax,
    radius: f.radius,
    path: f.path,
    duration: f.duration,
    elapsed: Date.now() - f.born, // negative while a school member waits its turn
    bornAt: f.born, // server clock time of the same moment, for lag compensation
  };
}

function fishPos(fish, when) {
  const u = (when - fish.born) / fish.duration;
  if (u < 0 || u > 1) return null;
  return pointAt(fish.path, u);
}

// A phone can report when it fired or hit the fish. Keep that time inside a
// short window around the server clock so a client cannot rewind the table far.
function clampClientTime(value, now) {
  if (value === null || value === undefined || value === '') return now;
  const t = Number(value);
  if (!Number.isFinite(t)) return now;
  return Math.min(now, Math.max(now - MAX_LAG_REWIND_MS, t));
}

function tick(room) {
  const now = Date.now();
  for (const fish of room.fishes.values()) {
    if (now - fish.born > fish.duration) {
      room.fishes.delete(fish.id);
      ioRef.to(room.id).emit('despawn', { id: fish.id });
    }
  }
  // During a wash the table stays empty; the new wave enters by itself.
  if (now < room.washUntil) return;
  if (now >= room.nextWashAt) {
    washRoom(room, now);
    return;
  }
  for (let i = 0; i < MAX_GROUPS_PER_TICK && room.fishes.size < TARGET_FISH; i++) {
    spawnGroup(room);
  }
  if (now >= room.nextBossAt) {
    const bossType = randomBossType();
    spawnGroup(room, bossType);
    room.nextBossAt = now + rand(BOSS_EVERY_MS[0], BOSS_EVERY_MS[1]);
    ioRef.to(room.id).emit('boss', { type: bossType.key, name: bossType.name });
  }
  if (now >= room.nextSpecialAt) {
    const special = randomSpecialType();
    spawnGroup(room, special);
    room.nextSpecialAt = now + rand(SPECIAL_EVERY_MS[0], SPECIAL_EVERY_MS[1]);
    ioRef.to(room.id).emit('special', { type: special.key, name: special.name });
  }
  if (now >= room.nextMikiAt) {
    const miki = FISH_TYPES.miki;
    spawnGroup(room, miki);
    room.nextMikiAt = now + rand(MIKI_EVERY_MS[0], MIKI_EVERY_MS[1]);
    ioRef.to(room.id).emit('miki', { type: miki.key, name: miki.name });
  }
  if (now >= room.nextWaveAt) {
    spawnWave(room);
    room.nextWaveAt = now + rand(WAVE_EVERY_MS[0], WAVE_EVERY_MS[1]);
  }
}

// ---------- Socket wiring ----------

async function attach(nsp) {
  ioRef = nsp;
  // Load the payout settings once, then refresh them away from the hit path.
  await rng.loadRtp(true);
  if (!rtpTimer) {
    rtpTimer = setInterval(() => {
      rng.loadRtp(true).catch((err) => console.error('[fish/rng] refresh failed:', err.message));
    }, 10_000);
    rtpTimer.unref?.();
  }
  await restoreCodeTables();

  nsp.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token;
      const payload = verifyToken(token);
      if (!payload || payload.kind !== 'player') return next(new Error('unauthorized'));
      const user = await prisma.user.findUnique({ where: { id: payload.uid } });
      if (!user) return next(new Error('unauthorized'));
      if (user.isBanned) return next(new Error('banned'));
      socket.data.user = { id: user.id, username: fishDisplayName(user), handle: user.username || null, role: user.role };
      socket.data.points = Number(user.fishPoints || 0);
      socket.data.accountBalance = Number(user.balance || 0);
      socket.data.bet = 1;
      socket.data.win = 0;
      socket.data.connectedAt = Date.now();
      socket.data.pendingShots = new Map();
      socket.data.shotTokens = SHOT_TOKEN_BURST;
      socket.data.shotTokenAt = Date.now();
      next();
    } catch (err) {
      next(new Error('auth failed'));
    }
  });

  nsp.on('connection', async (socket) => {
    const user = socket.data.user;
    let walletState;
    try {
      walletState = await acquireFishSession(user.id);
    } catch (err) {
      console.error('[game] wallet init error:', err);
      socket.disconnect(true);
      return;
    }
    if (socket.disconnected) {
      await releaseFishSession(user.id);
      return;
    }

    const room = createRoom(`solo:${user.id}:${socket.id}`, 'solo');
    socket.join(room.id);
    socket.data.room = room;
    socket.data.roomId = room.id;
    socket.data.seat = 0;
    room.sockets.add(socket.id);

    socket.data.points = walletState.fishPoints;
    socket.data.accountBalance = walletState.balance;
    socket.emit('init', {
      ...seatWire(room),
      ...ownWire(socket),
      user: { username: user.username, role: user.role },
      serverNow: Date.now(), // lets the client seed its clock before the first ping
      balance: socket.data.points,
      accountBalance: socket.data.accountBalance,
      credit: { addPoints: FISH_CREDIT_IN_POINTS, outPoints: FISH_CREDIT_OUT_POINTS },
      world: WORLD,
      bets: BETS,
      cfg: {
        cannon: CANNON,
        halfX: HALF_X,
        halfY: HALF_Y,
        bulletSpeed: BULLET_SPEED,
        fireIntervalMs: FIRE_INTERVAL_MS,
        maxBullets: MAX_BULLETS,
        shotTtlMs: SHOT_TTL_MS,
        freeRefill: FREE_REFILL,
        addPoints: FISH_CREDIT_IN_POINTS,
        outPoints: FISH_CREDIT_OUT_POINTS,
      },
      fishTypes: Object.fromEntries(
        Object.values(FISH_TYPES).map((t) => [
          t.key,
          {
            name: t.name,
            tier: t.tier,
            mult: t.mult,
            multMin: t.multMin || null,
            multMax: t.multMax || null,
            radius: t.radius,
            len: t.len,
            wid: t.wid,
            aoe: t.aoe || 0,
            wholeTable: !!t.wholeTable,
          },
        ])
      ),
      fishes: [...room.fishes.values()].map(fishWire),
    });

    socket.on('join', (msg, cb) => {
      if (typeof cb !== 'function') return;
      joinTable(socket, msg || {}, cb);
    });

    // The player changes their bet. The other stations show the new bet.
    socket.on('bet', (msg) => {
      const bet = Number(msg && msg.bet);
      if (!BETS.includes(bet)) return;
      socket.data.bet = bet;
      broadcastPlayer(socket);
    });

    // Small clock reply so the phone can line up its draw clock with this one.
    socket.on('time', (_msg, cb) => {
      if (typeof cb === 'function') cb(Date.now());
    });

    // Direct WebSocket credit transfer (+100 in / -200 out) avoids HTTP round-trips.
    socket.on('credit', async (msg, cb) => {
      if (typeof cb !== 'function') return;
      const kind = msg && msg.kind;
      const requestId = typeof msg?.requestId === 'string' ? msg.requestId.trim() : null;
      try {
        const result = kind === 'in'
          ? await creditFishIn(user.id, FISH_CREDIT_IN_POINTS, requestId)
          : kind === 'out'
            ? await creditFishOut(user.id, FISH_CREDIT_OUT_POINTS, requestId)
            : null;
        if (!result) return cb({ error: 'Invalid credit action' });
        pushBalance(user.id, result.fishPoints, result.balance);
        cb({
          ok: true,
          moved: kind === 'in' ? FISH_CREDIT_IN_POINTS : FISH_CREDIT_OUT_POINTS,
          ...result,
        });
      } catch (err) {
        cb({ error: err?.message || 'Could not move credit' });
      }
    });

    const handleShoot = (msg, cb, receivedAt) => {
      const pending = socket.data.pendingShots;
      const roomId = socket.data.roomId;
      let shotId = null;
      try {
        const bet = Number(msg && msg.bet);
        shotId = msg && typeof msg.shotId === 'string' ? msg.shotId.slice(0, 24) : null;
        const angle = Number(msg && msg.angle);
        const bounds = sanitizeBounds(msg && msg.bounds);
        if (!BETS.includes(bet) || !shotId || !Number.isFinite(angle) || angle <= -Math.PI || angle >= 0 || pending.has(shotId)) {
          shotId = null;
          return cb({ error: 'Bad shot' });
        }

        const now = receivedAt;
        const refill = Math.max(0, now - (socket.data.shotTokenAt || now)) / SHOT_TOKEN_REFILL_MS;
        const tokens = Math.min(SHOT_TOKEN_BURST, (socket.data.shotTokens ?? SHOT_TOKEN_BURST) + refill);
        socket.data.shotTokenAt = now;
        if (tokens < 1) {
          socket.data.shotTokens = tokens;
          shotId = null;
          return cb({ error: 'Too fast' });
        }

        if (pending.size >= MAX_PENDING_SHOTS) {
          for (const [id, s] of pending) if (now - s.at > SHOT_TTL_MS) pending.delete(id);
          if (pending.size >= MAX_PENDING_SHOTS) {
            shotId = null;
            return cb({ error: 'Too many shots in flight' });
          }
        }
        socket.data.shotTokens = tokens - 1;
        const firedAt = clampClientTime(msg && msg.firedAt, now);

        // Synchronous session debit: zero DB locks or waits per bullet.
        const betRes = sessionBet(user.id, bet);
        if (!betRes.ok) {
          shotId = null;
          return cb({ error: betRes.reason || 'Not enough points' });
        }
        const balance = betRes.balance;
        pending.set(shotId, { bet, at: now, firedAt, angle, bounds, paid: true });
        rng.recordBet(bet);
        socket.data.points = balance;
        socket.data.bet = bet;

        cb({ ok: true, balance });
        // The table sees the shooter's new points and bet.
        broadcastPlayer(socket);
        // Other players at the table draw this shot from the shooter's side
        // station and bounce it inside the shooter's screen bounds.
        socket.to(roomId).emit('shot', { shotId, by: user.username, seat: socket.data.seat, angle, bet, bounds });
      } catch (err) {
        if (shotId) pending.delete(shotId);
        console.error('[game] shoot error:', err);
        cb({ error: 'Server error' });
      }
    };

    // The player reports that a bullet left the table without a catch.
    // Close the shot: the bet is lost and the shot cannot catch a fish later.
    const handleMiss = (msg) => {
      const shotId = msg && typeof msg.shotId === 'string' ? msg.shotId.slice(0, 24) : null;
      if (shotId) socket.data.pendingShots.delete(shotId);
    };

    socket.on('shoot', (msg, cb) => {
      if (typeof cb !== 'function') return;
      handleShoot(msg, cb, Date.now());
    });
    socket.on('miss', (msg) => handleMiss(msg));
    socket.on('hit', (msg, cb) => {
      if (typeof cb !== 'function') return;
      handleHit(msg, cb, Date.now());
    });

    const handleHit = (msg, cb, receivedAt) => {
      try {
        const room = socket.data.room;
        if (!room) return cb({ error: 'Unknown shot' });
        const roomId = room.id;
        const shotId = msg && typeof msg.shotId === 'string' ? msg.shotId.slice(0, 24) : null;
        const fishId = Number(msg && msg.fishId);
        const pending = socket.data.pendingShots;
        if (!shotId || !pending.has(shotId)) return cb({ error: 'Unknown shot' });

        const shot = pending.get(shotId);
        if (!shot || !shot.paid) return cb({ error: 'Unknown shot' });
        const now = receivedAt;
        if (now - shot.at > SHOT_TTL_MS) {
          pending.delete(shotId);
          return cb({ error: 'Shot expired' });
        }

        const fish = room.fishes.get(fishId);
        if (!fish || fish.dead) return cb({ kill: false, gone: true });

        // Check the fish where the shooter saw it when the bullet touched it.
        // That time comes from the phone's synced clock and is kept within
        // MAX_LAG_REWIND_MS of the server clock, so a slow mobile network
        // does not make a real hit miss. Zero awaits run between check and kill.
        const firedAt = shot.firedAt || shot.at;
        let hitAt = clampClientTime(msg && msg.hitAt, now);
        hitAt = Math.max(hitAt, firedAt);
        const seat = typeof socket.data.seat === 'number' && CANNONS[socket.data.seat] ? socket.data.seat : 0;
        const pos = fishPos(fish, hitAt);
        if (!pos || !onShooterScreen(pos, seat)) return cb({ kill: false, gone: true });

        // The bullet needs time to fly (including wall bounces) and must pass
        // near the fish along the bounced path in the shooter's local view.
        const fishType = FISH_TYPES[fish.type];
        const localPos = localOf(pos, seat);
        const elapsedMs = Math.max(0, hitAt - firedAt);
        const maxDist = ((elapsedMs / 1000) + 0.65) * BULLET_SPEED + fish.radius + 150;
        const tol = Math.max(fish.radius, (fishType.len || fish.radius * 2) * 0.48) + 85;
        const ray = checkBouncedRay(shot.angle, localPos, shot.bounds, maxDist, tol, CANNON);
        if (ray.firstMatchDist === null) {
          return cb({ kill: false, gone: true });
        }
        const minMs = ((Math.max(0, ray.firstMatchDist - fish.radius - 150) / BULLET_SPEED) * 1000) * 0.7 - 60;
        if (elapsedMs < minMs) return cb({ kill: false, gone: true });

        pending.delete(shotId);

        const ownMult = rng.resolveEffectiveMult(fishType);

        // Special fish catch nearby fish (or whole table for Miki Bomb).
        // The chain is fixed before the roll, and its full raw value sets
        // the risk (with extra hard-margin factor on whole-table bombs).
        let chainTargets = [];
        if (fishType.aoe > 0 || fishType.wholeTable) {
          const live = [];
          for (const f of room.fishes.values()) {
            if (f.dead) continue;
            const p = fishPos(f, hitAt);
            if (p && onShooterScreen(p, seat)) live.push({ id: f.id, type: f.type, dead: false, pos: p, ref: f });
          }
          chainTargets = findChainTargets(live, { id: fish.id, pos }, fishType.aoe, fishType.wholeTable);
        }
        const outcome = resolveSpecialOutcome(fishType, ownMult, chainTargets);
        const totalMult = outcome.totalMult;

        if (!rng.rollKill(outcome.killMult)) {
          // The fish got away. Everyone still sees where this shot hit it.
          // shotId + x/y let other clients stop the exact ghost bullet at impact.
          socket.to(roomId).emit('hitfx', { shotId, by: user.username, fishId: fish.id, bet: shot.bet, kill: false, x: pos.x, y: pos.y });
          return cb({ kill: false });
        }

        fish.dead = true;
        room.fishes.delete(fish.id);
        const chain = [];
        chainTargets.forEach((t, i) => {
          t.ref.dead = true;
          room.fishes.delete(t.ref.id);
          const m = outcome.targetMults[i];
          chain.push({ fishId: t.ref.id, type: t.ref.type, mult: m, payout: shot.bet * m });
        });

        const payout = shot.bet * totalMult;
        rng.recordWin(payout);

        const result = {
          fishId: fish.id,
          type: fish.type,
          tier: fish.tier,
          by: user.username,
          bet: shot.bet,
          mult: ownMult,
          totalMult,
          payout,
          chain,
          isVariable: fish.multMin != null && fish.multMax != null,
        };

        const note = chain.length
          ? `${fishType.name} x${ownMult} + ${chain.length} more`
          : `${fishType.name} x${ownMult}`;
        const balance = sessionWin(user.id, payout, note) ?? Number(socket.data.points || 0) + payout;
        socket.data.points = balance;
        socket.data.win = payout;

        // Notify tablemates and shooter immediately in lockstep without waiting
        // on background DB ledger writes.
        socket.to(roomId).emit('hitfx', { shotId, by: user.username, fishId: fish.id, bet: shot.bet, kill: true, x: pos.x, y: pos.y });
        socket.to(roomId).emit('kill', result);
        cb({ kill: true, balance, ...result });
        broadcastPlayer(socket);
      } catch (err) {
        console.error('[game] hit error:', err);
        cb({ error: 'Server error' });
      }
    };

    socket.on('disconnect', async () => {
      leaveCurrentRoom(socket);
      // Give back bets for bullets that were still flying, then flush ledger to DB.
      try {
        const now = Date.now();
        let refund = 0;
        for (const s of socket.data.pendingShots.values()) {
          if (s.paid && now - s.at <= SHOT_TTL_MS) refund += s.bet;
        }
        socket.data.pendingShots.clear();
        if (refund > 0) {
          sessionRefund(user.id, refund, 'Shots in flight at disconnect');
        }
      } catch (err) {
        console.error('[game] refund error:', err);
      } finally {
        await releaseFishSession(user.id).catch((err) => {
          console.error('[game] session release error:', err);
        });
      }
    });
  });
}

// ---------- Hooks for the admin panel ----------

function kickUser(userId, reason = 'Your account has been banned.') {
  if (!ioRef) return;
  for (const [, socket] of ioRef.sockets) {
    if (socket.data.user && socket.data.user.id === userId) {
      socket.emit('kicked', { reason });
      socket.disconnect(true);
    }
  }
}

function pushBalance(userId, balance, accountBalance) {
  if (!ioRef) return;
  const liveBalance = getLiveFishPoints(userId, balance);
  for (const [, socket] of ioRef.sockets) {
    if (socket.data.user && socket.data.user.id === userId) {
      socket.data.points = liveBalance;
      if (accountBalance !== undefined) socket.data.accountBalance = accountBalance;
      socket.emit('balance', { balance: liveBalance, accountBalance });
      broadcastPlayer(socket);
    }
  }
}

// Pure in-memory snapshot of currently connected Fish players and their
// active session points for the admin Fish Manager (zero DB queries).
function getLiveFishSnapshot() {
  const updatedAt = Date.now();
  if (!ioRef) {
    return { onlineCount: 0, tableCount: 0, totalPoints: 0, players: [], updatedAt };
  }

  const byUser = new Map();
  for (const [, socket] of ioRef.sockets) {
    const user = socket.data.user;
    if (!user) continue;
    const room = socket.data.room;
    const mode = room?.mode || 'solo';
    const connectedAt = Number(socket.data.connectedAt || updatedAt);
    const prev = byUser.get(user.id);
    if (prev && prev.mode !== 'solo' && mode === 'solo') continue;
    if (prev && prev.mode === mode && prev.connectedAt > connectedAt) continue;

    byUser.set(user.id, {
      userId: user.id,
      name: user.username,
      handle: user.handle || null,
      points: getLiveFishPoints(user.id, socket.data.points),
      bet: Number(socket.data.bet || 1),
      mode,
      tableCode: room && mode !== 'solo' ? room.code : null,
      seat: typeof socket.data.seat === 'number' ? socket.data.seat : null,
      connectedAt,
    });
  }

  const players = [...byUser.values()].sort(
    (a, b) => b.points - a.points || a.userId - b.userId,
  );
  let tableCount = 0;
  for (const room of rooms.values()) {
    if (room.sockets.size > 0) tableCount += 1;
  }
  const totalPoints = players.reduce((sum, p) => sum + p.points, 0);

  return {
    onlineCount: players.length,
    tableCount,
    totalPoints,
    players,
    updatedAt,
  };
}

async function shutdownFish() {
  if (rtpTimer) {
    clearInterval(rtpTimer);
    rtpTimer = null;
  }
  if (ioRef) {
    const now = Date.now();
    for (const [, socket] of ioRef.sockets) {
      const pending = socket.data.pendingShots;
      const user = socket.data.user;
      if (!pending || !user) continue;
      let refund = 0;
      for (const s of pending.values()) {
        if (s.paid && now - s.at <= SHOT_TTL_MS) refund += s.bet;
      }
      pending.clear();
      if (refund > 0) sessionRefund(user.id, refund, 'Shots in flight at shutdown');
    }
  }
  for (const room of [...rooms.values()]) {
    clearInterval(room.timer);
    if (room.emptyTimer) clearTimeout(room.emptyTimer);
    room.emptyTimer = null;
    rooms.delete(room.id);
  }
  await flushAllFishSessions();
}

export { attach, getLiveFishSnapshot, kickUser, pushBalance, shutdownFish, BETS, FREE_REFILL };
