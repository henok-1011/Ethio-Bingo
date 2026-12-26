// Fish swim along cubic bezier paths through a fixed 1600x900 virtual table.
// A path is 4 control points; position at any moment is
// pointAt(path, elapsed / duration). The server never simulates frames, and
// the client evaluates the same formula for drawing.

const WORLD = { w: 1600, h: 900 };
const CX = WORLD.w / 2;
const CY = WORLD.h / 2;

// The fish table spans the full 1600 x 900 screen, with one player at the
// middle of each of the four screen edges: bottom, left, top, right.
// Top and bottom stations sit 78 px inside y = 0 / 900; left and right
// stations sit rotated vertically 60 px inside x = 0 / 1600 (~21 px card margin).
const HALF_X = 740;
const HALF_Y = 372; // CANNON.y - WORLD.h / 2
const HALF = HALF_Y;
const TANK = {
  x0: CX - HALF_X,
  y0: CY - HALF_Y,
  x1: CX + HALF_X,
  y1: CY + HALF_Y,
};
// The own cannon in the shooter's own view, at the bottom centre.
const CANNON = { x: CX, y: CY + HALF_Y };
// Shared-table cannon for each seat: 0 = bottom, 1 = left, 2 = top, 3 = right.
// Turning seat s's view by -s quarter turns puts their cannon at the bottom
// centre (CANNON) and maps the 4 edges onto each other cleanly.
const CANNONS = [
  { x: CANNON.x, y: CANNON.y },
  { x: TANK.x0, y: CY },
  { x: CX, y: TANK.y0 },
  { x: TANK.x1, y: CY },
];
const BULLET_SPEED = 1150; // world pixels per second

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// Normalized union/intersection extents of the four turned player views.
const MAX_NORM = Math.max((WORLD.w / 2) / HALF_X, (WORLD.h / 2) / HALF_Y);
const MIN_NORM = Math.min((WORLD.w / 2) / HALF_X, (WORLD.h / 2) / HALF_Y);
const CROSS = {
  x0: Math.floor(CX - MAX_NORM * HALF_X), // -96
  y0: Math.floor(CY - MAX_NORM * HALF_Y), // 0
  x1: Math.ceil(CX + MAX_NORM * HALF_X),  // 1696
  y1: Math.ceil(CY + MAX_NORM * HALF_Y),  // 900
};
// The middle rectangle visible in all four turned views.
const CORE = {
  x0: Math.ceil(CX - MIN_NORM * HALF_X),  // 0
  y0: Math.ceil(CY - MIN_NORM * HALF_Y),  // 48
  x1: Math.floor(CX + MIN_NORM * HALF_X), // 1600
  y1: Math.floor(CY + MIN_NORM * HALF_Y), // 852
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// A point on one of the four wing edges of the cross, `margin` pixels outside
// it. Every such point is off-screen in all four turned views.
function wingPoint(wing, margin) {
  const pad = 70; // stay away from the corners of the wing
  switch (wing) {
    case 'left':
      return { x: -margin, y: rand(pad, WORLD.h - pad) };
    case 'right':
      return { x: WORLD.w + margin, y: rand(pad, WORLD.h - pad) };
    case 'top':
      return { x: rand(CORE.x0 + pad, CORE.x1 - pad), y: CROSS.y0 - margin };
    default:
      return { x: rand(CORE.x0 + pad, CORE.x1 - pad), y: CROSS.y1 + margin };
  }
}

const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

// True when the path is in view (for some player) between its two ends: only
// the start and the end go off screen. It stops the fish from slipping off
// the screen and back in mid-swim near a corner of the cross.
function staysInView(path) {
  let state = 0; // 0 = before, 1 = on a screen, 2 = after
  for (let i = 0; i <= 24; i++) {
    const off = offScreen(pointAt(path, i / 24));
    if (!off) {
      if (state === 2) return false;
      state = 1;
    } else if (state === 1) {
      state = 2;
    }
  }
  // The fish must start off screen, cross a screen and leave off screen.
  return state === 2;
}

// A curved path from one wing of the cross to another, `margin` must be large
// enough that the fish (and its school) starts and ends fully off-screen. The
// curve goes through the middle square that every player sees, so the fish
// crosses the fish table and can be caught on the way.
function randomPath(margin = 140) {
  const r = Math.random();
  // One quarter from each side, so fish come in from all directions.
  const from = r < 0.25 ? 'left' : r < 0.5 ? 'right' : r < 0.75 ? 'top' : 'bottom';
  // Mostly cross to the opposite wing; sometimes turn to a side wing.
  let to = OPPOSITE[from];
  if (Math.random() < 0.22) {
    to = from === 'left' || from === 'right' ? pick(['top', 'bottom']) : pick(['left', 'right']);
  }
  for (let tries = 0; tries < 16; tries++) {
    const p0 = wingPoint(from, margin);
    const p3 = wingPoint(to, margin);
    // A path that only cuts a corner is too short: the fish would be on the
    // table for a moment only. Pick the end points again in that case.
    if (Math.hypot(p3.x - p0.x, p3.y - p0.y) < 820) continue;

    // Interior control points bend the path into a lazy curve. They stay in
    // the middle square, so the fish does not slip off the screen in mid-swim.
    const t1 = rand(0.25, 0.4);
    const t2 = rand(0.6, 0.75);
    const b1 = { x: rand(-150, 150), y: rand(-170, 170) };
    const b2 = { x: rand(-150, 150), y: rand(-170, 170) };
    const p1 = {
      x: clamp(p0.x + (p3.x - p0.x) * t1 + b1.x, CORE.x0 + 30, CORE.x1 - 30),
      y: clamp(p0.y + (p3.y - p0.y) * t1 + b1.y, CORE.y0 + 40, CORE.y1 - 40),
    };
    const p2 = {
      x: clamp(p0.x + (p3.x - p0.x) * t2 + b2.x, CORE.x0 + 30, CORE.x1 - 30),
      y: clamp(p0.y + (p3.y - p0.y) * t2 + b2.y, CORE.y0 + 40, CORE.y1 - 40),
    };
    const path = { p0, p1, p2, p3 };
    // The middle of the swim passes over the fish table, and the fish stays
    // on some screen until it swims out at the far end.
    if (onTable(pointAt(path, 0.5), 80) && staysInView(path)) return path;
  }
  // Fallback: a straight lane across the screen through the table.
  return straightPath(rand(180, WORLD.h - 180), Math.random() < 0.5, margin);
}

// A straight left-to-right or right-to-left lane across the whole screen (used
// by fish waves). It starts and ends `margin` pixels off the screen.
function straightPath(y, fromLeft, margin = 140) {
  const x0 = fromLeft ? -margin : WORLD.w + margin;
  const x3 = fromLeft ? WORLD.w + margin : -margin;
  return {
    p0: { x: x0, y },
    p1: { x: x0 + (x3 - x0) / 3, y },
    p2: { x: x0 + ((x3 - x0) * 2) / 3, y },
    p3: { x: x3, y },
  };
}

function offsetPath(path, dx, dy) {
  const o = (p) => ({ x: p.x + dx, y: p.y + dy });
  return { p0: o(path.p0), p1: o(path.p1), p2: o(path.p2), p3: o(path.p3) };
}

function pointAt(path, u) {
  const t = Math.max(0, Math.min(1, u));
  const k = 1 - t;
  const { p0, p1, p2, p3 } = path;
  return {
    x: k * k * k * p0.x + 3 * k * k * t * p1.x + 3 * k * t * t * p2.x + t * t * t * p3.x,
    y: k * k * k * p0.y + 3 * k * k * t * p1.y + 3 * k * t * t * p2.y + t * t * t * p3.y,
  };
}

function pathLength(path, steps = 14) {
  let len = 0;
  let prev = pointAt(path, 0);
  for (let i = 1; i <= steps; i++) {
    const p = pointAt(path, i / steps);
    len += Math.hypot(p.x - prev.x, p.y - prev.y);
    prev = p;
  }
  return len;
}

// True when a point is on the fish table (the square tank), with some slack.
function onTable(pos, slack = 0) {
  return pos.x >= TANK.x0 - slack && pos.x <= TANK.x1 + slack && pos.y >= TANK.y0 - slack && pos.y <= TANK.y1 + slack;
}

// True when a point is on the screen of the player at `seat` (0..3), in shared
// table coordinates. Every seat sees a 1600x900 screen turned into their POV.
function onView(pos, seat) {
  const p = localOf(pos, seat);
  return p.x >= 0 && p.x <= WORLD.w && p.y >= 0 && p.y <= WORLD.h;
}

// True when no player can see this point: it is off the screen in all 4 views.
function offScreen(pos) {
  for (let seat = 0; seat < 4; seat++) if (onView(pos, seat)) return false;
  return true;
}

// Sideways distance from a point to the straight line that leaves the cannon
// at `angle`. Small means the fish is on the line of fire.
function offsetFromRay(angle, pos, origin = CANNON) {
  const dx = pos.x - origin.x;
  const dy = pos.y - origin.y;
  return Math.abs(dx * Math.sin(angle) - dy * Math.cos(angle));
}

// Wide phone screens show extra water beside the 1600 x 900 table (see
// MAX_EXTRA_X / MAX_EXTRA_Y in game.js). A fish is hittable while it shows on
// the shooter's screen, including this extra water.
const VIEW_EXTRA_X = 320;
const VIEW_EXTRA_Y = 240;

// Clamp client-reported screen bounce walls inside the maximum possible view.
function sanitizeBounds(b) {
  const minX = -VIEW_EXTRA_X;
  const maxX = WORLD.w + VIEW_EXTRA_X;
  const minY = -VIEW_EXTRA_Y;
  const maxY = WORLD.h + VIEW_EXTRA_Y;
  if (!b || typeof b !== 'object') return { x0: 0, x1: WORLD.w, y0: 0, y1: WORLD.h };
  const x0 = clamp(Number.isFinite(Number(b.x0)) ? Number(b.x0) : 0, minX, CANNON.x - 100);
  const x1 = clamp(Number.isFinite(Number(b.x1)) ? Number(b.x1) : WORLD.w, CANNON.x + 100, maxX);
  const y0 = clamp(Number.isFinite(Number(b.y0)) ? Number(b.y0) : 0, minY, CANNON.y - 100);
  const y1 = clamp(Number.isFinite(Number(b.y1)) ? Number(b.y1) : WORLD.h, CANNON.y + 8, maxY);
  return { x0, x1, y0, y1 };
}

// Distance from `pos` to the bounced ray leaving `origin` at `angle` inside
// `bounds` over total travel up to `maxDist`. Returns the closest approach
// within `maxDist`, plus the path length `hitDist` at that closest point.
function checkBouncedRay(angle, pos, bounds, maxDist, tolerance, origin = CANNON) {
  const b = sanitizeBounds(bounds);
  let px = clamp(origin.x, b.x0, b.x1);
  let py = clamp(origin.y, b.y0, b.y1);
  let dx = Math.cos(angle);
  let dy = Math.sin(angle);
  let rem = Math.max(0, maxDist);
  let cum = 0;
  let bestOff = Infinity;
  let bestDist = 0;
  let firstMatchDist = null;

  for (let i = 0; i < 40 && rem > 0.01; i++) {
    const tx = dx > 1e-9 ? (b.x1 - px) / dx : dx < -1e-9 ? (b.x0 - px) / dx : Infinity;
    const ty = dy > 1e-9 ? (b.y1 - py) / dy : dy < -1e-9 ? (b.y0 - py) / dy : Infinity;
    const wallT = Math.min(tx, ty);
    const segLen = Math.min(rem, wallT);
    if (segLen > 0) {
      const proj = clamp(((pos.x - px) * dx + (pos.y - py) * dy) / segLen, 0, 1);
      const cx = px + dx * segLen * proj;
      const cy = py + dy * segLen * proj;
      const off = Math.hypot(pos.x - cx, pos.y - cy);
      const d = cum + segLen * proj;
      if (off < bestOff) {
        bestOff = off;
        bestDist = d;
      }
      if (firstMatchDist === null && off <= tolerance) {
        firstMatchDist = d;
      }
      px += dx * segLen;
      py += dy * segLen;
      cum += segLen;
      rem -= segLen;
    }
    if (rem <= 0.01) break;
    if (wallT <= 1e-6 && segLen <= 1e-6) {
      // Degenerate corner touch: push slightly inward and reflect.
      if (tx <= ty) dx = -dx;
      if (ty <= tx) dy = -dy;
      px = clamp(px + dx * 0.01, b.x0, b.x1);
      py = clamp(py + dy * 0.01, b.y0, b.y1);
      continue;
    }
    if (tx <= ty + 1e-6) dx = -dx;
    if (ty <= tx + 1e-6) dy = -dy;
  }
  return { bestOff, bestDist, firstMatchDist };
}

// Position of a shared-table point in the view of the player at `seat`.
// In their own view the screen is 0..WORLD.w by 0..WORLD.h and their cannon
// sits at the bottom centre (CANNON), with the 4 table edges mapped 1:1.
function localOf(pos, seat) {
  const nx = (pos.x - CX) / HALF_X;
  const ny = (pos.y - CY) / HALF_Y;
  let rx, ry;
  switch (((-seat % 4) + 4) % 4) {
    case 1: rx = -ny; ry = nx; break;
    case 2: rx = -nx; ry = -ny; break;
    case 3: rx = ny; ry = -nx; break;
    default: return { x: pos.x, y: pos.y };
  }
  return { x: CX + rx * HALF_X, y: CY + ry * HALF_Y };
}

// True when `pos` shows on the shooter's screen (seat 0..3), with the extra
// water a wide phone screen can show. A fish off that screen cannot be hit.
function onShooterScreen(pos, seat) {
  const p = localOf(pos, seat);
  return p.x >= -VIEW_EXTRA_X && p.x <= WORLD.w + VIEW_EXTRA_X &&
    p.y >= -VIEW_EXTRA_Y && p.y <= WORLD.h + VIEW_EXTRA_Y;
}

export {
  WORLD,
  TANK,
  CROSS,
  CORE,
  HALF_X,
  HALF_Y,
  CANNON,
  CANNONS,
  BULLET_SPEED,
  VIEW_EXTRA_X,
  VIEW_EXTRA_Y,
  rand,
  pick,
  randomPath,
  straightPath,
  offsetPath,
  pointAt,
  pathLength,
  onTable,
  onView,
  offScreen,
  localOf,
  onShooterScreen,
  offsetFromRay,
  sanitizeBounds,
  checkBouncedRay,
};
