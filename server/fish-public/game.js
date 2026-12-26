// Fish Arcade game client.
//
// The server owns the fish, the bets and the prizes. This file draws the
// table, moves the bullets, and tells the server "this shot touched this
// fish". The server then decides if the fish is caught.
//
// The table is always 1600 x 900 "world" pixels. The whole stage is scaled
// with CSS to fit the screen. On a phone held upright the stage is turned
// 90 degrees, so the game always plays wide.

/* global Phaser, io, Sfx */

(() => {
  'use strict';

  const W = 1600;
  const H = 900;
  const FONT = '"Lilita One", "Noto Sans Ethiopic", "Trebuchet MS", sans-serif';
  const ADD = Phaser.BlendModes.ADD;
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => Math.round(n).toLocaleString('en-US');
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  const TOKEN_KEY = 'bingo_player_token';
  const apiToken = () => localStorage.getItem(TOKEN_KEY) || '';
  const parentWindow = (() => {
    try { return window.parent && window.parent !== window ? window.parent : null; } catch { return null; }
  })();
  function postToParent(msg) {
    try { if (parentWindow) parentWindow.postMessage(msg, window.location.origin); } catch { /* ignore */ }
  }
  function exitToLobby() {
    if (parentWindow) postToParent({ type: 'fish:exit' });
    else location.href = '/';
  }

  // Fish drawn from the side are flipped when they swim left, so the belly
  // stays down. Upright characters (miki) always keep their head up and only
  // flip left/right. Top-down fish (turtle, ray, shark, crab) just turn.
  const SIDE_VIEW = new Set(['stripe', 'butterfly', 'clown', 'tang', 'angel', 'parrot', 'golden', 'puffer']);
  const UPRIGHT_VIEW = new Set(['miki']);
  const TIER_DEPTH = { small: 0, mid: 1, special: 2, big: 3, boss: 4 };
  const CANNON_SCALE = 1.05;
  const MUZZLE = 120; // distance from the cannon centre to the barrel tip at scale 1
  // In your own view you are always at the bottom centre (the main one), with
  // the full dock, points, bet and buttons. The other players sit at the
  // middle of the other three sides of the table: left, top and right.
  // Every station uses the same horizontal dock card: CREDIT on the left, the
  // gun in the middle, WIN on the right, the bet plate below the gun.
  const DOCK_SCALE = 0.72;
  const OTHER_DOCK_SCALE = 0.48;
  const OTHER_CANNON_SCALE = 0.48;

  const S = {
    scene: null,
    game: null,
    sceneReady: false,
    backdrop: null,
    socket: null,
    ready: false,
    atlas: null,
    me: null,
    bets: [1],
    betIdx: 0,
    cfg: { cannon: { x: 800, y: 822 }, halfX: 740, halfY: 372, bulletSpeed: 1150, fireIntervalMs: 160, maxBullets: 30, shotTtlMs: 20000, freeRefill: false },
    types: {},
    serverBalance: 0,
    accountBalance: 0,
    credit: { addPoints: 100, outPoints: 200 },
    creditBusy: false,
    creditBusyKind: null,
    creditSeq: 0,
    btnCreditIn: null,
    btnCreditOut: null,
    pendingBet: 0,
    shownBalance: -1,
    lastWin: 0,
    shownWin: -1,
    clock: { offset: null, bestRtt: Infinity, at: 0 }, // local perf clock -> server clock
    mode: 'solo',
    code: null,
    players: [],
    maxSeats: 1,
    seat: 0, // my seat number at the table
    seatList: [], // [{ name, seat, points, bet, win }] for every player at the table
    others: new Map(), // username -> other player's side station
    othersKey: '', // names and seats of the side stations on screen
    ghost: [], // bullets fired by other players (drawn only)
    fishes: new Map(),
    bullets: [],
    shotSeq: 0,
    sid: Math.random().toString(36).slice(2, 8) + '-',
    aim: -Math.PI / 2,
    recoil: 0,
    firing: false,
    firePid: null,
    nextFireAt: 0,
    buttons: [],
    modal: null,
    firstShot: false,
    lastNoCredit: 0,
  };

  // Estimate the server clock with a small ping. Fish positions and hit times
  // use this clock, so the server checks the fish where the player saw it.
  function serverNowAt(perfNow = performance.now()) {
    return S.clock.offset == null ? null : perfNow + S.clock.offset;
  }

  let clockTimer = 0;
  function syncClock() {
    const sock = S.socket;
    if (!sock || !sock.connected) return;
    const t0 = performance.now();
    sock.emit('time', null, (serverNow) => {
      const t1 = performance.now();
      const s = Number(serverNow);
      const rtt = t1 - t0;
      if (!Number.isFinite(s) || rtt < 0 || rtt > 5000) return;
      const offset = s - (t0 + t1) / 2;
      const seenAt = performance.now();
      const stale = S.clock.offset == null || seenAt - S.clock.at > 20000;
      if (stale || rtt <= S.clock.bestRtt) {
        S.clock.offset = offset;
        S.clock.bestRtt = rtt;
        S.clock.at = seenAt;
      } else if (rtt <= S.clock.bestRtt * 1.2) {
        S.clock.offset = S.clock.offset * 0.7 + offset * 0.3;
        S.clock.at = seenAt;
      }
    });
  }

  // Remember the shared table in this tab, so a reload or a short connection
  // loss puts the player back at the same table.
  function saveTablePref() {
    try {
      if (S.mode === 'code' && S.code) sessionStorage.setItem('fish_table', JSON.stringify({ mode: 'code', code: S.code }));
      else if (S.mode === 'random') sessionStorage.setItem('fish_table', JSON.stringify({ mode: 'random', code: S.code || null }));
      else sessionStorage.removeItem('fish_table');
    } catch { /* storage off */ }
  }

  function maybeRejoin() {
    let pref = null;
    try {
      pref = JSON.parse(sessionStorage.getItem('fish_table') || 'null');
    } catch { /* storage off */ }
    if (!pref || S.mode !== 'solo') return;
    let msg = pref.mode === 'code' && pref.code
      ? { mode: 'join', code: pref.code }
      : pref.mode === 'random'
        ? (pref.code ? { mode: 'random', code: pref.code } : { mode: 'random' })
        : null;
    if (!msg) return;
    const savedCode = pref.code || null;
    let tries = 0;
    const tryOnce = () => {
      S.socket.emit('join', msg, (res) => {
        if (res && res.ok) {
          saveTablePref();
          if (msg.mode === 'join') toast(`Back at private table ${res.code}`, '#ffd6f2');
          else if (savedCode && res.code === savedCode) toast(`Back at random table ${res.code}`, '#8ff6ff');
          else toast('Quick play · random table', '#8ff6ff');
          return;
        }
        const err = (res && res.error) || '';
        // A reload can overlap the old socket for a moment. Try again.
        if (err === 'You are already at this table.' && tries < 3) {
          tries++;
          setTimeout(tryOnce, 700);
          return;
        }
        // The old random table is gone or full: go to quick play for a table.
        if (msg.mode === 'random' && msg.code) {
          msg = { mode: 'random' };
          tries = 0;
          tryOnce();
          return;
        }
        try { sessionStorage.removeItem('fish_table'); } catch { /* storage off */ }
        if (msg.mode === 'join') toast(`Private table ${msg.code} is closed · you are in a solo table`, '#ffe27a');
      });
    };
    tryOnce();
  }

  // ------------------------------------------------------------ stage fit

  const root = $('root');
  const stage = $('stage');
  const safeProbe = $('safe-probe');
  // The table is always 1600 x 900 world px. On a screen that is not 16:9,
  // the drawn world is made wider (or a little taller) with more water beside
  // the table, so the game fills the whole phone screen. The table keeps its
  // shape and size; nothing is stretched or cut off.
  const MAX_EXTRA_X = 320; // world px added on each side at most
  const MAX_EXTRA_Y = 240;
  const view = {
    s: 1, rot: false, cx: 0, cy: 0,
    x0: 0, x1: W, y0: 0, y1: H, cw: W, ch: H,
    sa: { l: 0, t: 0, r: 0, b: 0 },
  };

  // Safe area insets (camera cutout, rounded corners) from CSS env().
  function safeArea() {
    if (!safeProbe) return { l: 0, t: 0, r: 0, b: 0 };
    const cs = getComputedStyle(safeProbe);
    return {
      l: parseFloat(cs.paddingLeft) || 0,
      t: parseFloat(cs.paddingTop) || 0,
      r: parseFloat(cs.paddingRight) || 0,
      b: parseFloat(cs.paddingBottom) || 0,
    };
  }

  // World space from each world edge to the safe line of the phone screen.
  // In the turned phone view the world axes swap with the screen axes.
  function worldSafe() {
    const k = 1 / (view.s || 1);
    const sa = view.sa;
    return view.rot
      ? { left: sa.t * k, right: sa.b * k, top: sa.r * k, bottom: sa.l * k }
      : { left: sa.l * k, right: sa.r * k, top: sa.t * k, bottom: sa.b * k };
  }

  function placeModeBadge() {
    const badge = $('mode-badge');
    if (!badge) return;
    const ws = worldSafe();
    badge.style.left = Math.round(ws.left + 34) + 'px';
    badge.style.top = Math.round(ws.top + 34) + 'px';
  }

  function setButtonPos(b, x, y) {
    b.x = x;
    b.y = y;
    b.img.setPosition(x, y);
    b.ico.setPosition(x, y - (b.txt ? b.r * 0.14 : 0));
    if (b.txt) b.txt.setPosition(x, y + b.r * 0.5);
  }

  // Sound and menu sit at the top-right corner of the screen, inside the safe area.
  function placeCornerButtons() {
    if (!S.bSound || !S.bMenu) return;
    const ws = worldSafe();
    const rx = view.x1 - ws.right;
    const ty = view.y0 + ws.top;
    setButtonPos(S.bMenu, rx - 74, ty + 64);
    setButtonPos(S.bSound, rx - 170, ty + 64);
  }

  // The reef picture covers the whole drawn world. The middle copy is the
  // normal 1600 x 900 reef; the copies beside it are mirrored, so the extra
  // water joins the table with no seam.
  function paintBackdrop() {
    const sc = S.scene;
    if (!S.backdrop) S.backdrop = [];
    for (const img of S.backdrop) img.destroy();
    S.backdrop.length = 0;
    const c0 = Math.floor(view.x0 / W), c1 = Math.floor((view.x1 - 1) / W);
    const r0 = Math.floor(view.y0 / H), r1 = Math.floor((view.y1 - 1) / H);
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        S.backdrop.push(sc.add.image((c + 0.5) * W, (r + 0.5) * H, 'reef')
          .setDepth(0)
          .setFlipX((((c % 2) + 2) % 2) === 1)
          .setFlipY((((r % 2) + 2) % 2) === 1));
      }
    }
  }

  // Keep the drawn world, the camera, the backdrop and the corner buttons in
  // step with the screen. Called from fit() and at the end of create().
  function applyWorld() {
    const sc = S.scene;
    if (!sc || !S.sceneReady) return;
    placeModeBadge();
    const cw = view.cw, ch = view.ch;
    const key = [cw, ch, view.x0, view.y0, view.s, view.rot, view.sa.l, view.sa.t, view.sa.r, view.sa.b].join(',');
    if (S.worldKey === key) return;
    S.worldKey = key;
    const cam = sc.cameras.main;
    if (S.game && (S.game.scale.width !== cw || S.game.scale.height !== ch)) {
      S.game.scale.resize(cw, ch);
    }
    if (cam.width !== cw || cam.height !== ch) cam.setViewport(0, 0, cw, ch);
    cam.setScroll(view.x0, view.y0);
    paintBackdrop();
    placeCornerButtons();
  }

  function fit() {
    const w0 = Math.max(1, window.innerWidth || 1);
    const h0 = Math.max(1, window.innerHeight || 1);
    root.style.width = w0 + 'px';
    root.style.height = h0 + 'px';
    view.rot = coarseMq.matches && h0 > w0 * 1.05;
    const sa = safeArea();
    view.sa = sa;
    const l = sa.l, t = sa.t, r = sa.r, b = sa.b;
    // Fit the whole 1600 x 900 table inside the safe part of the screen. The
    // table always shows inside; the rest of the screen is filled with more
    // of the same water world.
    const vw = Math.max(1, w0 - l - r);
    const vh = Math.max(1, h0 - t - b);
    view.s = view.rot ? Math.min(vh / W, vw / H) : Math.min(vw / W, vh / H);
    view.cx = l + vw / 2;
    view.cy = t + vh / 2;
    const s = view.s;
    // World edges that the full physical screen shows, including the strips
    // behind the safe area.
    let xA, xB, yA, yB;
    if (view.rot) {
      xA = W / 2 - view.cy / s;
      xB = W / 2 + (h0 - view.cy) / s;
      yA = H / 2 - (w0 - view.cx) / s;
      yB = H / 2 + view.cx / s;
    } else {
      xA = W / 2 - view.cx / s;
      xB = W / 2 + (w0 - view.cx) / s;
      yA = H / 2 - view.cy / s;
      yB = H / 2 + (h0 - view.cy) / s;
    }
    // Extra water past the table on each side. Both sides get the same
    // amount, so the table stays exactly in the middle. Very wide or very
    // tall screens stop at the cap and keep a soft frame.
    const ex = Math.min(MAX_EXTRA_X, Math.max(0, Math.ceil(Math.max(-xA, xB - W))));
    const ey = Math.min(MAX_EXTRA_Y, Math.max(0, Math.ceil(Math.max(-yA, yB - H))));
    view.x0 = -ex;
    view.x1 = W + ex;
    view.y0 = -ey;
    view.y1 = H + ey;
    view.cw = view.x1 - view.x0;
    view.ch = view.y1 - view.y0;
    stage.style.width = view.cw + 'px';
    stage.style.height = view.ch + 'px';
    stage.style.left = view.cx + 'px';
    stage.style.top = view.cy + 'px';
    stage.style.transform = `translate(-50%, -50%) rotate(${view.rot ? 90 : 0}deg) scale(${s})`;
    applyWorld();
  }
  // Full screen and screen turns can change the viewport more than once on
  // some phones. Fit again at once and a few more times after the change.
  function refit() {
    fit();
    requestAnimationFrame(fit);
    for (const ms of [80, 250, 600, 1200]) setTimeout(fit, ms);
  }
  const coarseMq = window.matchMedia('(pointer: coarse)');
  if (coarseMq.addEventListener) coarseMq.addEventListener('change', refit);
  else if (coarseMq.addListener) coarseMq.addListener(refit);
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', refit);
  document.addEventListener('fullscreenchange', refit);
  document.addEventListener('webkitfullscreenchange', refit);
  if (screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', refit);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fit);
    window.visualViewport.addEventListener('scroll', fit);
  }

  // Screen point -> world point (undo the CSS scale and turn).
  function toWorld(clientX, clientY) {
    const dx = clientX - view.cx;
    const dy = clientY - view.cy;
    return view.rot
      ? { x: W / 2 + dy / view.s, y: H / 2 - dx / view.s }
      : { x: W / 2 + dx / view.s, y: H / 2 + dy / view.s };
  }

  // -------------------------------------------------------------- helpers

  function text(x, y, str, size, color = '#ffffff', stroke = '#062a5a', thick = 5) {
    return S.scene.add.text(x, y, str, {
      fontFamily: FONT,
      fontSize: size + 'px',
      color,
      stroke,
      strokeThickness: thick,
    }).setOrigin(0.5);
  }

  function gold(t) {
    const g = t.context.createLinearGradient(0, 0, 0, t.height);
    g.addColorStop(0.1, '#fffbd0');
    g.addColorStop(0.5, '#ffd23a');
    g.addColorStop(0.95, '#f08a00');
    t.setFill(g);
    return t;
  }

  function tierOf(bet) {
    const i = S.bets.indexOf(bet);
    const n = S.bets.length;
    return i < n * 0.43 ? 1 : i < n * 0.72 ? 2 : 3;
  }

  // The shared fish table spans the four edges of the 1600 x 900 screen.
  // Your seat turns the whole table so your own side is always at the bottom
  // of your screen: seat 0 = bottom, 1 = left, 2 = top, 3 = right.
  const TURN = { x: W / 2, y: H / 2 };
  function turnAxes() {
    return {
      hx: S.cfg.halfX || 740,
      hy: S.cfg.halfY || (S.cfg.cannon.y - TURN.y),
    };
  }
  function turn(x, y, q) {
    const { hx, hy } = turnAxes();
    const nx = (x - TURN.x) / hx;
    const ny = (y - TURN.y) / hy;
    let rx, ry;
    switch (((q % 4) + 4) % 4) {
      case 1: rx = -ny; ry = nx; break;
      case 2: rx = -nx; ry = -ny; break;
      case 3: rx = ny; ry = -nx; break;
      default: return { x, y };
    }
    return { x: TURN.x + rx * hx, y: TURN.y + ry * hy };
  }
  function turnVec(vx, vy, q) {
    const { hx, hy } = turnAxes();
    const nx = vx / hx;
    const ny = vy / hy;
    let rx, ry;
    switch (((q % 4) + 4) % 4) {
      case 1: rx = -ny; ry = nx; break;
      case 2: rx = -nx; ry = -ny; break;
      case 3: rx = ny; ry = -nx; break;
      default: return { vx, vy };
    }
    return { vx: rx * hx, vy: ry * hy };
  }
  // Turn a fish path from the shared table into my view.
  function localPath(wp) {
    if (!S.seat) return wp;
    const q = -S.seat;
    const a = turn(wp.p0.x, wp.p0.y, q);
    const b = turn(wp.p1.x, wp.p1.y, q);
    const c = turn(wp.p2.x, wp.p2.y, q);
    const d = turn(wp.p3.x, wp.p3.y, q);
    return { p0: a, p1: b, p2: c, p3: d };
  }
  // Where another player's station sits in my view.
  // diff = (their seat - my seat) mod 4: 1 = left, 2 = top, 3 = right.
  // Left and right stations sit vertically along the left and right edges.
  function sideFor(diff) {
    const { hx, hy } = turnAxes();
    if (diff === 1) return { id: 'left', x: W / 2 - hx, y: H / 2, rot: Math.PI / 2 };
    if (diff === 2) return { id: 'top', x: W / 2, y: H / 2 - hy, rot: 0 };
    return { id: 'right', x: W / 2 + hx, y: H / 2, rot: -Math.PI / 2 };
  }

  // The badge on the table and the menu both say which kind of table
  // the player is at: solo, random multiplayer (quick play) or private code.
  function updateRoomUi() {
    const badge = $('mode-badge');
    const n = S.players.length;
    if (badge) {
      badge.className = S.mode;
      if (S.mode === 'random') badge.textContent = `QUICK PLAY · RANDOM MULTIPLAYER · ${n}/${S.maxSeats}`;
      else if (S.mode === 'code') badge.textContent = `PRIVATE TABLE ${S.code || ''} · ${n}/${S.maxSeats}`;
      else badge.textContent = 'SOLO TABLE · ONLY YOU';
    }
    const line = $('menu-mode');
    if (line) {
      if (S.mode === 'random') line.textContent = `ከሌሎች ጋር በአንድ ጠረጴዛ ላይ ነዎት — ${n} ከ ${S.maxSeats} ቦታ ተይዟል።`;
      else if (S.mode === 'code') line.textContent = `የግል ጠረጴዛ ${S.code || ''} ላይ ነዎት — ${n} ከ ${S.maxSeats} ቦታ ተይዟል።`;
      else line.textContent = 'ብቻዎን ነዎት — ሌላ ማንም መቀላቀል አይችልም።';
    }
    const pl = $('menu-players');
    if (pl) pl.textContent = S.mode === 'solo' ? 'ተጫዋቾች፦ እርስዎ ብቻ' : 'ተጫዋቾች፦ ' + (S.players.join(', ') || 'ማንም የለም');
  }

  function toast(msg, color = '#ffffff') {
    const sc = S.scene;
    if (!sc) return;
    if (S.toastText) S.toastText.destroy();
    const t = text(W / 2, 250, msg, 40, color, '#041a3a', 8).setDepth(60).setAlpha(0);
    S.toastText = t;
    sc.tweens.add({ targets: t, alpha: 1, y: 236, duration: 160 });
    sc.tweens.add({ targets: t, alpha: 0, delay: 1500, duration: 400, onComplete: () => { if (S.toastText === t) S.toastText = null; t.destroy(); } });
  }

  // ------------------------------------------------------------ wave wash

  // Draw two water-sheet textures for the wave wash: a dark back sheet and a
  // bright front sheet with a foam line. They are made here, so there are no
  // extra files to download.
  function makeWashTextures(sc) {
    if (sc.textures.exists('wash_front')) return;
    const tw = 640, th = 900;
    const layer = (key, colors, amp) => {
      const tex = sc.textures.createCanvas(key, tw, th);
      const c = tex.getContext();
      c.clearRect(0, 0, tw, th);
      const edge = (y) => 120 + amp * Math.sin(y / 52) + amp * 0.45 * Math.sin(y / 21 + 1.7);
      c.beginPath();
      for (let y = 0; y <= th; y += 6) {
        if (y === 0) c.moveTo(edge(y), y); else c.lineTo(edge(y), y);
      }
      for (let y = th; y >= 0; y -= 6) c.lineTo(tw, y);
      c.closePath();
      const g = c.createLinearGradient(90, 0, tw, 0);
      g.addColorStop(0, colors[0]);
      g.addColorStop(0.22, colors[1]);
      g.addColorStop(0.62, colors[2]);
      g.addColorStop(1, 'rgba(10,60,150,0)');
      c.fillStyle = g;
      c.fill();
      c.beginPath();
      for (let y = 0; y <= th; y += 6) {
        if (y === 0) c.moveTo(edge(y), y); else c.lineTo(edge(y), y);
      }
      c.strokeStyle = colors[3];
      c.lineWidth = 16;
      c.lineJoin = 'round';
      c.stroke();
      for (let i = 0; i < 70; i++) {
        const y = Math.random() * th;
        const x = 150 + Math.random() * 360;
        const r = 3 + Math.random() * 12;
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.fillStyle = `rgba(230,250,255,${(0.08 + Math.random() * 0.22).toFixed(2)})`;
        c.fill();
      }
      tex.refresh();
    };
    layer('wash_back', ['rgba(20,110,210,0.55)', 'rgba(30,140,230,0.45)', 'rgba(10,80,180,0.18)', 'rgba(120,200,255,0.5)'], 34);
    layer('wash_front', ['rgba(210,245,255,0.9)', 'rgba(90,200,255,0.62)', 'rgba(20,110,210,0.25)', 'rgba(255,255,255,0.95)'], 46);
  }

  // A fish caught by the wave wash: it is swept off the screen with a spin.
  function washFishAway(f) {
    const sc = S.scene;
    const parts = [f.spr, f.shadow, ...f.extras];
    f.dead = true;
    S.fishes.delete(f.id);
    if (!sc) return;
    const dx = 560 + Math.random() * 160;
    const dur = 560 + Math.random() * 260;
    for (const p of parts) {
      if (!p || !p.active) continue;
      const tw = {
        targets: p,
        x: p.x + dx,
        y: p.y - 60 - Math.random() * 120,
        alpha: 0,
        duration: dur,
        ease: 'Sine.easeIn',
        onComplete: () => p.destroy(),
      };
      if (p === f.spr || p === f.shadow) tw.angle = (p.angle || 0) + 200;
      sc.tweens.add(tw);
    }
  }

  // The big wave sweeps from the left of the screen to the right, over the
  // table but under the docks and buttons.
  function sweepWashFx() {
    const sc = S.scene;
    if (!sc) return;
    const xl = view.x0, xr = view.x1;
    const hgt = view.y1 - view.y0 + 80;
    // A slow wash, so players can see it coming and get ready for the next round.
    const sheets = [
      ['wash_back', 19.2, 260, 3300, 0.9],
      ['wash_front', 19.6, 0, 2900, 1],
    ];
    for (const [key, depth, delay, dur, alpha] of sheets) {
      const img = sc.add.image(xl - 560, H / 2, key)
        .setOrigin(0, 0.5).setDepth(depth).setAlpha(alpha).setDisplaySize(640, hgt);
      sc.tweens.add({ targets: img, x: xr - 40, delay, duration: dur, ease: 'Sine.easeInOut', onComplete: () => img.destroy() });
    }
    sc.cameras.main.shake(900, 0.004);
    sc.cameras.main.flash(420, 110, 190, 255);
  }

  function waveWash() {
    if (!S.scene) {
      S.fishes.clear();
      return;
    }
    for (const f of [...S.fishes.values()]) washFishAway(f);
    sweepWashFx();
  }

  // ---------------------------------------------------------------- fish

  function bez(p, t, out) {
    const k = 1 - t;
    const a = k * k * k;
    const b = 3 * k * k * t;
    const c = 3 * k * t * t;
    const d = t * t * t;
    out.x = a * p.p0.x + b * p.p1.x + c * p.p2.x + d * p.p3.x;
    out.y = a * p.p0.y + b * p.p1.y + c * p.p2.y + d * p.p3.y;
    const e = 3 * k * k;
    const f = 6 * k * t;
    const g = 3 * t * t;
    out.dx = e * (p.p1.x - p.p0.x) + f * (p.p2.x - p.p1.x) + g * (p.p3.x - p.p2.x);
    out.dy = e * (p.p1.y - p.p0.y) + f * (p.p2.y - p.p1.y) + g * (p.p3.y - p.p2.y);
  }
  const tmp = { x: 0, y: 0, dx: 0, dy: 0 };

  function addFish(w) {
    const sc = S.scene;
    const meta = S.atlas.fish[w.type];
    if (!meta || S.fishes.has(w.id)) return;
    const t = S.types[w.type] || {};
    const len = t.len || meta.w;
    const wid = t.wid || meta.h;
    const rad = Math.min(len, wid) * 0.38;
    const key = 'fish_' + w.type;
    const shadow = sc.add.image(-999, -999, key, 0).setTintFill(0x00101e).setAlpha(0.3).setDepth(5).setVisible(false);
    const spr = sc.add.sprite(-999, -999, key, 0)
      .setDepth(10 + (TIER_DEPTH[w.tier] || 0) * 0.5 + (w.id % 400) * 0.001)
      .setVisible(false);
    spr.play({ key: 'swim_' + w.type, startFrame: Math.floor(Math.random() * meta.frames) });
    const elapsed = Number.isFinite(Number(w.elapsed)) ? Number(w.elapsed) : 0;
    const bornAt = Number.isFinite(Number(w.bornAt)) ? Number(w.bornAt) : null;
    const f = {
      id: w.id, type: w.type, tier: w.tier, mult: w.mult,
      wp: w.path, path: localPath(w.path), duration: w.duration,
      born: performance.now() - elapsed, bornAt,
      spr, shadow, rad, seg: Math.max(0, len * 0.44 - rad),
      x: -999, y: -999, ang: 0, on: false, dead: false,
      side: SIDE_VIEW.has(w.type), upright: UPRIGHT_VIEW.has(w.type),
      lift: 12 + rad * 0.22, flashUntil: 0, tinted: false, extras: [],
    };
    if (w.tier === 'boss') {
      f.aura = sc.add.image(-999, -999, 'ui', 'aura').setBlendMode(ADD).setDepth(9).setScale(1.25).setAlpha(0.85).setVisible(false);
      f.label = gold(text(-999, -999, `x${w.multMin}-${w.multMax}`, 34, '#ffd23a', '#5a2a00', 6)).setDepth(15).setVisible(false);
      f.extras.push(f.aura, f.label);
    } else if (w.type === 'miki') {
      f.aura = sc.add.image(-999, -999, 'ui', 'aura').setBlendMode(ADD).setDepth(9).setScale(1.22)
        .setTint(0xff4218).setAlpha(0.65).setVisible(false);
      f.glow2 = sc.add.image(-999, -999, 'ui', 'glow').setBlendMode(ADD).setDepth(9).setScale(2.5)
        .setTint(0xff9c24).setAlpha(0.45).setVisible(false);
      f.extras.push(f.aura, f.glow2);
    } else if (w.tier === 'special') {
      f.aura = sc.add.image(-999, -999, 'ui', 'glow').setBlendMode(ADD).setDepth(9).setScale(2.2)
        .setTint(w.type === 'crab' ? 0xff7a30 : 0x60b8ff).setAlpha(0.6).setVisible(false);
      f.extras.push(f.aura);
    }
    S.fishes.set(f.id, f);
  }

  function destroyFish(f) {
    f.dead = true;
    f.spr.destroy();
    f.shadow.destroy();
    for (const e of f.extras) e.destroy();
    S.fishes.delete(f.id);
  }

  function updateFish(now, time) {
    const sNow = serverNowAt(now);
    for (const f of S.fishes.values()) {
      const u = f.bornAt != null && sNow != null
        ? (sNow - f.bornAt) / f.duration
        : (now - f.born) / f.duration;
      if (u >= 1) {
        destroyFish(f);
        continue;
      }
      if (u < 0) {
        f.on = false;
        continue;
      }
      bez(f.path, u, tmp);
      f.x = tmp.x;
      f.y = tmp.y;
      f.ang = Math.atan2(tmp.dy, tmp.dx);
      // Every fish whose body touches the screen can be hit, also near the edges.
      // Fish fully off the screen cannot be hit.
      f.on = f.x >= view.x0 - f.rad && f.x <= view.x1 + f.rad &&
        f.y >= view.y0 - f.rad && f.y <= view.y1 + f.rad;
      const flipX = f.upright && tmp.dx < 0;
      const flipY = !f.upright && f.side && tmp.dx < 0;
      const rot = f.upright ? Math.sin(time * 0.0055 + f.id) * 0.14 : f.ang;
      f.spr.setPosition(f.x, f.y).setRotation(rot).setFlipX(flipX).setFlipY(flipY).setVisible(true);
      f.shadow.setPosition(f.x + f.lift * 0.8, f.y + f.lift).setRotation(rot).setFlipX(flipX).setFlipY(flipY)
        .setFrame(f.spr.frame.name).setVisible(true);
      if (f.tinted !== now < f.flashUntil) {
        f.tinted = !f.tinted;
        if (f.tinted) f.spr.setTint(0xff8a8a);
        else f.spr.clearTint();
      }
      if (f.aura) {
        f.aura.setPosition(f.x, f.y).setVisible(true);
        if (f.tier === 'boss') f.aura.rotation = time * 0.0006;
        else if (f.type === 'miki') {
          f.aura.rotation = time * 0.0012;
          f.aura.setAlpha(0.5 + 0.16 * Math.sin(time * 0.008));
          if (f.glow2) f.glow2.setPosition(f.x, f.y).setScale(2.35 + 0.25 * Math.sin(time * 0.01)).setVisible(true);
        } else f.aura.setAlpha(0.45 + 0.25 * Math.sin(time * 0.006));
      }
      if (f.label) f.label.setPosition(f.x, f.y - f.rad - 46).setVisible(f.on);
    }
  }

  // Distance from a point to the fish's body line.
  function fishDist(f, x, y) {
    const cx = Math.cos(f.ang);
    const sy = Math.sin(f.ang);
    const px = x - f.x;
    const py = y - f.y;
    const t = clamp(px * cx + py * sy, -f.seg, f.seg);
    return Math.hypot(px - cx * t, py - sy * t);
  }

  // ------------------------------------------------------------- shooting

  function clampAim(a) {
    // The cannon only points into the upper half of the table.
    if (a > 0) a = a > Math.PI / 2 ? -Math.PI : 0;
    return clamp(a, -Math.PI + 0.07, -0.07);
  }

  function noCredit() {
    const now = performance.now();
    S.firing = false;
    const bal = S.serverBalance - S.pendingBet;
    let i = S.betIdx;
    while (i > 0 && S.bets[i] > bal) i--;
    if (S.bets[i] <= bal && i !== S.betIdx) {
      setBet(i);
      toast('Bet lowered to ' + S.bets[i], '#ffe27a');
      return;
    }
    if (S.bullets.length > 0 || S.pendingBet > 0) return; // shots in flight can still win
    if (now - S.lastNoCredit < 1200 || S.modal) return;
    S.lastNoCredit = now;
    Sfx.error();
    if (S.serverBalance >= S.bets[0]) return;
    notice(
      'NO CREDIT',
      `You need more credit. Press +${S.credit.addPoints} above the CREDIT box to add from your account, or go back to the lobby to deposit.`,
      'OK',
      closeModal,
    );
  }

  function dropBullet(b) {
    if (b.gone) return;
    b.gone = true;
    if (!b.betCleared) {
      b.betCleared = true;
      S.pendingBet = Math.max(0, S.pendingBet - b.bet);
    }
    b.spr.destroy();
    const i = S.bullets.indexOf(b);
    if (i >= 0) S.bullets.splice(i, 1);
  }

  // A bullet that leaves the table is lost. Tell the server so the shot is
  // closed and cannot be used again.
  function missShot(b) {
    if (b.gone) return;
    S.socket.emit('miss', { shotId: b.id });
    dropBullet(b);
  }

  function bounceBounds() {
    return {
      x0: view.x0 + 8,
      x1: view.x1 - 8,
      y0: view.y0 + 8,
      y1: view.y1 - 8,
    };
  }

  function sendHit(b, fishId, hitAt) {
    const msg = { shotId: b.id, fishId };
    if (Number.isFinite(hitAt)) msg.hitAt = Math.round(hitAt);
    S.socket.emit('hit', msg, (res) => {
      if (b.gone) return;
      if (!res || res.error) return dropBullet(b);
      if (res.gone) {
        // The fish was already caught or left the table, or the shot missed it.
        // The shot is still good, so the bullet flies on (cooldown avoids
        // immediate re-claims while still overlapping this fish).
        const now = performance.now();
        (b.ignore || (b.ignore = new Map())).set(fishId, now + 350);
        b.state = 'fly';
        b.lastAt = now;
        if (b.waitAt && now - b.waitAt > 350) netFx(b.x, b.y, b.tier);
        b.spr.setVisible(true);
        return;
      }
      dropBullet(b);
      if (res.kill) {
        S.serverBalance = res.balance;
        onKill(res, true);
      }
    });
  }

  function fire(now) {
    const sc = S.scene;
    const bet = S.bets[S.betIdx];
    if (!S.ready || S.modal) return;
    if (S.bullets.length >= S.cfg.maxBullets) return;
    if (S.creditBusy) {
      if (S.creditBusyKind === 'out') return;
      if (S.creditBusyKind === 'in' && S.serverBalance - S.pendingBet < bet) return;
    }
    if (S.serverBalance - S.pendingBet < bet) return noCredit();

    const c = S.cfg.cannon;
    const ang = S.aim;
    const tier = tierOf(bet);
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const mouth = MUZZLE * CANNON_SCALE;
    const x = c.x + cos * mouth;
    const y = c.y + sin * mouth;
    const bounds = bounceBounds();
    const firedAt = serverNowAt(now);
    const spr = sc.add.image(x, y, 'ui', 'bullet_' + tier).setOrigin(86 / 120, 0.5).setRotation(ang).setDepth(16).setScale(1.25);
    const b = {
      id: S.sid + (S.shotSeq++).toString(36),
      x, y, ang, bet, tier, spr, bounds,
      vx: cos * S.cfg.bulletSpeed, vy: sin * S.cfg.bulletSpeed,
      state: 'fly', born: now, lastAt: now, waitAt: 0, acked: false, betCleared: false, ignore: null, gone: false,
    };
    S.bullets.push(b);
    S.pendingBet += bet;
    S.nextFireAt = now + S.cfg.fireIntervalMs;

    const shootMsg = { bet, shotId: b.id, angle: ang, bounds };
    if (Number.isFinite(firedAt)) shootMsg.firedAt = Math.round(firedAt);
    S.socket.emit('shoot', shootMsg, (res) => {
      if (!b.betCleared) {
        b.betCleared = true;
        S.pendingBet = Math.max(0, S.pendingBet - bet);
      }
      if (res && res.ok) {
        S.serverBalance = res.balance;
        b.acked = true;
      } else {
        dropBullet(b);
        if (res && res.error === 'Not enough points') noCredit();
      }
    });

    // cannon kick, flash, sound
    S.recoil = 14;
    S.muzzle.setPosition(x, y).setRotation(Math.random() * 6.28).setScale(0.5 + tier * 0.14).setAlpha(1).setVisible(true);
    sc.tweens.add({ targets: S.muzzle, alpha: 0, scale: S.muzzle.scale * 1.5, duration: 90 });
    Sfx.shoot(tier);
    if (!S.firstShot) {
      S.firstShot = true;
      if (S.hint) S.hint.destroy();
    }
  }

  function netFx(x, y, tier) {
    const sc = S.scene;
    const k = [0.6, 0.76, 0.92][tier - 1];
    const n = sc.add.image(x, y, 'ui', 'net').setDepth(17).setScale(k * 0.3).setRotation(Math.random() * 6.28);
    sc.tweens.add({ targets: n, scale: k, duration: 130, ease: 'Back.easeOut' });
    sc.tweens.add({ targets: n, alpha: 0, delay: 190, duration: 260, onComplete: () => n.destroy() });
  }

  function onBulletHit(b, f, now) {
    b.state = 'wait';
    b.waitAt = now;
    b.spr.setVisible(false);
    netFx(b.x, b.y, b.tier);
    Sfx.hit();
    f.flashUntil = now + 110;
    // Send the hit at once without waiting for shoot ack.
    sendHit(b, f.id, serverNowAt(now));
  }

  function reflectInBox(b, xKey, yKey, vxKey, vyKey, box) {
    let bounced = false;
    if (b[xKey] < box.x0) { b[xKey] = box.x0 + (box.x0 - b[xKey]); b[vxKey] = Math.abs(b[vxKey]); bounced = true; }
    else if (b[xKey] > box.x1) { b[xKey] = box.x1 - (b[xKey] - box.x1); b[vxKey] = -Math.abs(b[vxKey]); bounced = true; }
    if (b[yKey] < box.y0) { b[yKey] = box.y0 + (box.y0 - b[yKey]); b[vyKey] = Math.abs(b[vyKey]); bounced = true; }
    else if (b[yKey] > box.y1) { b[yKey] = box.y1 - (b[yKey] - box.y1); b[vyKey] = -Math.abs(b[vyKey]); bounced = true; }
    return bounced;
  }

  function updateBullets(now, _dt) {
    const ttl = S.cfg.shotTtlMs || 20000;
    for (let i = S.bullets.length - 1; i >= 0; i--) {
      const b = S.bullets[i];
      const stepDt = Math.min(Math.max(0, (now - (b.lastAt || now)) / 1000), 0.25);
      b.lastAt = now;
      if (b.state !== 'fly') {
        if (b.state === 'wait' && b.waitAt && now - b.waitAt > 6000) dropBullet(b);
        continue;
      }
      if (now - b.born > ttl) {
        missShot(b);
        continue;
      }

      const steps = Math.max(2, Math.ceil(stepDt / 0.008));
      const subDt = stepDt / steps;
      for (let s = 0; s < steps && b.state === 'fly'; s++) {
        b.x += b.vx * subDt;
        b.y += b.vy * subDt;
        // Bullets bounce off the screen walls until they hit a fish.
        if (reflectInBox(b, 'x', 'y', 'vx', 'vy', b.bounds || bounceBounds())) {
          b.ang = Math.atan2(b.vy, b.vx);
        }

        const tipX = b.x + Math.cos(b.ang) * 18;
        const tipY = b.y + Math.sin(b.ang) * 18;
        let hit = null;
        let bestD = 1e9;
        for (const f of S.fishes.values()) {
          if (!f.on || f.dead) continue;
          if (b.ignore) {
            const until = b.ignore.get(f.id);
            if (until && now < until) continue;
          }
          const d = Math.min(fishDist(f, b.x, b.y), fishDist(f, tipX, tipY)) - f.rad;
          if (d < 16 && d < bestD) {
            bestD = d;
            hit = f;
          }
        }
        if (hit) onBulletHit(b, hit, now);
      }
      b.spr.setPosition(b.x, b.y).setRotation(b.ang);
    }
  }

  // ------------------------------------------------------- other players

  // Other players sit at the middle of the other three sides of the table,
  // as seen in your view: left, top and right. Your own station is the bottom
  // side. Every station uses the same horizontal dock card as your own dock:
  // CREDIT on the left, the gun in the middle, WIN on the right, the bet plate
  // and + / - buttons below the gun. Other players' + / - buttons are shown,
  // but only their owner can use them.

  function destroyOther(o) {
    for (const part of o.parts) part.destroy();
  }

  // A side station card and its cannon. The cannon sits on the card's turret
  // plate at the middle of the table side (side.x, side.y). Left and right
  // stations are rotated 90 degrees so they sit vertically on the screen edges.
  function makeOtherStation(p, side, diff) {
    const sc = S.scene;
    const c = side;
    const D = S.atlas.dock;
    const k = OTHER_DOCK_SCALE;
    const dy = -D.pivotY * k; // centre of the dock card relative to turret (0, 0)
    const bgCard = sc.add.container(c.x, c.y).setDepth(20).setRotation(c.rot || 0);
    const fgCard = sc.add.container(c.x, c.y).setDepth(25).setRotation(c.rot || 0);
    bgCard.add(sc.add.image(0, dy, 'ui', 'dock').setScale(k));

    const wy = dy + (D.winY + D.winH / 2) * k;
    const cl = (-D.winX - D.winW) * k;
    const wl = D.winX * k;
    const bw = D.winW * k;
    fgCard.add(text(cl + 8, wy - 7, 'CREDIT', 12, '#8ff6ff', '#3a0612', 3).setOrigin(0, 0.5));
    const tCredit = gold(text(cl + bw - 8, wy + 2, '0', 23, '#ffd23a', '#3a0a00', 4)).setOrigin(1, 0.5);
    fgCard.add(tCredit);
    fgCard.add(text(wl + 8, wy - 7, 'WIN', 12, '#ffe27a', '#04122e', 3).setOrigin(0, 0.5));
    const tWin = gold(text(wl + bw - 8, wy + 2, '0', 23, '#ffd23a', '#04122e', 4)).setOrigin(1, 0.5);
    fgCard.add(tWin);
    const tBet = text(0, dy + (D.plateY + 1) * k, '1', 15, '#ffe27a', '#2a0508', 3);
    fgCard.add(tBet);

    // + and - buttons: shown for every player, but only your own dock works
    const r = 19;
    const mkOtherBtn = (x, icon) => {
      fgCard.add(sc.add.image(x, dy + D.btnY * k, 'ui', 'btn_blue').setScale(r / 52).setAlpha(0.82));
      fgCard.add(sc.add.image(x, dy + D.btnY * k, 'ui', 'ico_' + icon).setScale((r / 44) * 0.92).setAlpha(0.9));
    };
    mkOtherBtn(-D.btnX * k, 'minus');
    mkOtherBtn(D.btnX * k, 'plus');

    // Name: under the card for the top side, or along the inner water edge for sides.
    const nameY = c.id === 'top' ? dy + (D.h / 2) * k + 14 : dy - (D.h / 2) * k - 12;
    const nameText = text(c.id === 'top' ? 0 : cl, nameY, p.name, 16, '#dff3ff', '#04163a', 4)
      .setOrigin(c.id === 'top' ? 0.5 : 0, 0.5);
    fgCard.add(nameText);

    const muzzle = sc.add.image(0, 0, 'ui', 'muzzle').setBlendMode(ADD).setDepth(23).setVisible(false);
    // Rest aimed at the middle of the table.
    const restAim = Math.atan2(H / 2 - c.y, W / 2 - c.x);
    const cannon = sc.add.image(c.x, c.y, 'ui', 'cannon_1')
      .setDepth(22).setScale(OTHER_CANNON_SCALE).setRotation(restAim + Math.PI / 2);

    const o = {
      name: p.name, seat: p.seat, side: c, diff, parts: [bgCard, fgCard, cannon, muzzle], cannon, muzzle,
      tCredit, tWin, tBet, creditMaxW: bw - 68, winMaxW: bw - 58,
      points: null, win: null, bet: null, tier: 1,
    };
    fitNumber(nameText, p.name, bw * 2);
    return o;
  }

  // Put the points, win and bet of a player on their side station.
  function updateOtherStation(o, p) {
    if (p.points !== undefined && Number(p.points) !== o.points) {
      o.points = Number(p.points);
      fitNumber(o.tCredit, fmt(o.points), o.creditMaxW);
    }
    if (p.win !== undefined && Number(p.win) !== o.win) {
      o.win = Number(p.win);
      fitNumber(o.tWin, fmt(o.win), o.winMaxW);
    }
    const bet = Number(p.bet || 1);
    if (bet !== o.bet) {
      o.bet = bet;
      o.tBet.setText(String(bet));
    }
    const tier = tierOf(bet);
    if (o.tier !== tier) {
      o.tier = tier;
      o.cannon.setFrame('cannon_' + tier);
    }
  }

  // Draw the other players' side stations from the seat list. My seat turns
  // the table, so the side of a player is (their seat - my seat) mod 4:
  // 1 = left, 2 = top, 3 = right.
  function syncOthers() {
    if (!S.scene) return;
    const shown = (S.seatList || [])
      .filter((p) => p && p.name && !(S.me && p.name === S.me.username))
      .map((p) => ({ ...p, diff: ((((Number(p.seat) || 0) - S.seat) % 4) + 4) % 4 }))
      .filter((p) => p.diff > 0)
      .sort((a, b) => (a.seat || 0) - (b.seat || 0));
    const key = S.seat + '|' + shown.map((p) => p.name + ':' + p.seat).join('|');
    if (key !== S.othersKey) {
      clearGhosts();
      S.othersKey = key;
      for (const p of shown) {
        S.others.set(p.name, makeOtherStation(p, sideFor(p.diff), p.diff));
      }
    }
    for (const p of shown) {
      const o = S.others.get(p.name);
      if (o) updateOtherStation(o, p);
    }
  }

  const endedGhostShots = new Map();

  function clearGhosts() {
    for (const o of S.others.values()) destroyOther(o);
    S.others.clear();
    S.othersKey = '';
    for (const b of S.ghost) b.spr.destroy();
    S.ghost.length = 0;
    endedGhostShots.clear();
  }

  function spawnGhostBullet(o, ang, bounds, dir, tier, by, shotId) {
    if (shotId) {
      const exp = endedGhostShots.get(shotId);
      if (exp) {
        endedGhostShots.delete(shotId);
        if (exp > performance.now()) return;
      }
    }
    const sc = S.scene;
    const c = o.side;
    const cos = Math.cos(dir);
    const sin = Math.sin(dir);
    const m = MUZZLE * OTHER_CANNON_SCALE;
    const x = c.x + cos * m;
    const y = c.y + sin * m;
    // Track the ghost bullet in the shooter's local space so wall bounces
    // match across every player's screen.
    const lm = MUZZLE * CANNON_SCALE;
    const lx = S.cfg.cannon.x + Math.cos(ang) * lm;
    const ly = S.cfg.cannon.y + Math.sin(ang) * lm;
    const lvx = Math.cos(ang) * S.cfg.bulletSpeed;
    const lvy = Math.sin(ang) * S.cfg.bulletSpeed;
    const spr = sc.add.image(x, y, 'ui', 'bullet_' + tier)
      .setOrigin(86 / 120, 0.5).setRotation(dir).setDepth(16).setScale(0.95);
    if (S.ghost.length >= 120) S.ghost.shift().spr.destroy();
    S.ghost.push({
      shotId: shotId || null,
      spr, x, y, lx, ly, lvx, lvy,
      diff: o.diff,
      bounds: bounds || { x0: 8, x1: W - 8, y0: 8, y1: H - 8 },
      born: performance.now(),
      by,
    });
  }

  // The server tells the table when another player fires. Their cannon aims at
  // `angle` in their own view. My view maps that velocity vector by the seat
  // difference, so the shot leaves their station on my screen towards the exact
  // same fish it flies at on their screen and bounces along their walls.
  function otherShot(d) {
    if (!S.scene || !d) return;
    const o = S.others.get(d.by);
    if (!o) return;
    const ang = Number(d.angle);
    if (!Number.isFinite(ang)) return;
    const c = o.side;
    const v = turnVec(Math.cos(ang) * S.cfg.bulletSpeed, Math.sin(ang) * S.cfg.bulletSpeed, o.diff);
    const dir = Math.atan2(v.vy, v.vx);
    const tier = tierOf(Number(d.bet));
    o.cannon.setFrame('cannon_' + tier);
    o.tier = tier;
    o.cannon.rotation = dir + Math.PI / 2;
    const m = MUZZLE * OTHER_CANNON_SCALE;
    o.muzzle.setPosition(c.x + Math.cos(dir) * m, c.y + Math.sin(dir) * m)
      .setRotation(Math.random() * 6.28).setScale(0.34 + tier * 0.1).setAlpha(1).setVisible(true);
    S.scene.tweens.add({ targets: o.muzzle, alpha: 0, duration: 100 });
    spawnGhostBullet(o, ang, d.bounds, dir, tier, d.by, d.shotId);
  }

  function updateGhostBullets(now, dt) {
    const ttl = S.cfg.shotTtlMs || 20000;
    for (let i = S.ghost.length - 1; i >= 0; i--) {
      const b = S.ghost[i];
      if (now - b.born > ttl) {
        b.spr.destroy();
        S.ghost.splice(i, 1);
        continue;
      }
      for (let s = 0; s < 2; s++) {
        b.lx += b.lvx * dt * 0.5;
        b.ly += b.lvy * dt * 0.5;
        reflectInBox(b, 'lx', 'ly', 'lvx', 'lvy', b.bounds);
      }
      const wp = turn(b.lx, b.ly, b.diff);
      const wv = turnVec(b.lvx, b.lvy, b.diff);
      b.x = wp.x;
      b.y = wp.y;
      b.spr.setPosition(wp.x, wp.y).setRotation(Math.atan2(wv.vy, wv.vx));
    }
  }

  // Another player's bullet hit a fish. Match by exact shotId when present
  // so fast-moving or bounced shots never leave stray ghost bullets behind.
  function stopGhostAt(by, x, y, shotId) {
    if (shotId) {
      const exactIdx = S.ghost.findIndex((b) => b.shotId === shotId);
      if (exactIdx >= 0) {
        S.ghost[exactIdx].spr.destroy();
        S.ghost.splice(exactIdx, 1);
        return;
      }
      if (endedGhostShots.size > 120) endedGhostShots.clear();
      endedGhostShots.set(shotId, performance.now() + 5000);
    }
    let best = -1;
    let bestD = 500; // farther bullets are not this hit
    for (let i = 0; i < S.ghost.length; i++) {
      const b = S.ghost[i];
      if (by && b.by !== by) continue;
      const dist = Math.hypot(b.x - x, b.y - y);
      if (dist < bestD) {
        bestD = dist;
        best = i;
      }
    }
    if (best >= 0) {
      S.ghost[best].spr.destroy();
      S.ghost.splice(best, 1);
    }
  }

  function onHitFx(d) {
    if (!S.scene || !d || !d.fishId) return;
    const f = S.fishes.get(d.fishId);
    const now = performance.now();
    let x = Number(d.x);
    let y = Number(d.y);
    if (f && f.on && !f.dead) {
      x = f.x;
      y = f.y;
      f.flashUntil = now + 160;
    } else if (Number.isFinite(x) && Number.isFinite(y)) {
      const lp = turn(x, y, -S.seat);
      x = lp.x;
      y = lp.y;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    stopGhostAt(d.by, x, y, d.shotId);
    netFx(x, y, tierOf(Number(d.bet)));
    Sfx.hit();
  }

  // ---------------------------------------------------------- win effects

  function floatText(x, y, str, size) {
    const sc = S.scene;
    const t = gold(text(clamp(x, 90, W - 90), clamp(y, 70, H - 160), str, size, '#ffd23a', '#6a2c00', Math.max(6, size * 0.16))).setDepth(40).setScale(0.3);
    sc.tweens.add({ targets: t, scale: 1, duration: 200, ease: 'Back.easeOut' });
    sc.tweens.add({ targets: t, y: t.y - 80, alpha: 0, delay: 650, duration: 500, ease: 'Sine.easeIn', onComplete: () => t.destroy() });
  }

  function coins(x, y, n, toPanel) {
    const sc = S.scene;
    const tx = S.creditPos.x;
    const ty = S.creditPos.y;
    for (let i = 0; i < n; i++) {
      const c = sc.add.sprite(x, y, 'ui', 'coin_0').setDepth(35).setScale(0.4);
      c.play({ key: 'coin', startFrame: i % 8 });
      const a = Math.random() * 6.28;
      const d = 40 + Math.random() * (60 + n * 5);
      sc.tweens.add({
        targets: c, x: x + Math.cos(a) * d, y: y + Math.sin(a) * d * 0.8, scale: 0.8 + Math.random() * 0.25,
        duration: 260, ease: 'Cubic.easeOut',
      });
      sc.tweens.add({
        targets: c, x: toPanel ? tx + (Math.random() - 0.5) * 120 : x, y: toPanel ? ty : y - 60, scale: 0.45, alpha: toPanel ? 1 : 0,
        delay: 420 + i * 32, duration: 480, ease: 'Cubic.easeIn',
        onComplete: () => {
          c.destroy();
          if (toPanel && i % 3 === 0) {
            S.tCredit.setScale(S.tCredit.baseScale * 1.14);
          }
        },
      });
    }
  }

  function burst(x, y, big) {
    const sc = S.scene;
    const r = sc.add.image(x, y, 'ui', 'ring').setBlendMode(ADD).setDepth(18).setScale(0.2).setTint(0xfff0a0);
    sc.tweens.add({ targets: r, scale: big ? 2.6 : 1.1, alpha: 0, duration: big ? 520 : 340, ease: 'Cubic.easeOut', onComplete: () => r.destroy() });
    const g = sc.add.image(x, y, 'ui', 'glow').setBlendMode(ADD).setDepth(18).setScale(big ? 5 : 2.2);
    sc.tweens.add({ targets: g, alpha: 0, duration: 300, onComplete: () => g.destroy() });
    S.sparks.explode(big ? 34 : 12, x, y);
  }

  function bolt(x1, y1, x2, y2) {
    const sc = S.scene;
    const g = sc.add.graphics().setDepth(19).setBlendMode(ADD);
    const pts = [[x1, y1]];
    const n = Math.max(3, Math.round(Math.hypot(x2 - x1, y2 - y1) / 34));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      pts.push([x1 + (x2 - x1) * t + (Math.random() - 0.5) * 44, y1 + (y2 - y1) * t + (Math.random() - 0.5) * 44]);
    }
    pts.push([x2, y2]);
    for (const [w, col, a] of [[14, 0x2a7aff, 0.35], [6, 0x9fe8ff, 0.85], [2.5, 0xffffff, 1]]) {
      g.lineStyle(w, col, a);
      g.beginPath();
      g.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
      g.strokePath();
    }
    sc.tweens.add({ targets: g, alpha: 0, delay: 120, duration: 260, onComplete: () => g.destroy() });
  }

  // Takes the fish off the table with a spin, and returns where it was.
  function catchFish(f) {
    const sc = S.scene;
    const pos = { x: f.x, y: f.y, rad: f.rad };
    const spr = f.spr;
    f.spr = { destroy() {} }; // the tween owns the sprite now
    destroyFish(f);
    spr.clearTint();
    spr.setDepth(30);
    sc.tweens.add({
      targets: spr, angle: spr.angle + 540, scale: 1.25, duration: 300, ease: 'Cubic.easeOut',
      onComplete: () => sc.tweens.add({ targets: spr, scale: 0, alpha: 0, duration: 200, onComplete: () => spr.destroy() }),
    });
    return pos;
  }

  function mikiBlastFx(x, y) {
    const sc = S.scene;
    Sfx.mikiBoom();
    sc.cameras.main.shake(680, 0.016);
    sc.cameras.main.flash(460, 255, 165, 65);
    const sun = sc.add.image(x, y, 'ui', 'aura').setBlendMode(ADD).setDepth(18).setScale(0.35).setTint(0xffc840);
    sc.tweens.add({ targets: sun, scale: 4.5, angle: 160, alpha: 0, duration: 760, ease: 'Cubic.easeOut', onComplete: () => sun.destroy() });
    const core = sc.add.image(x, y, 'ui', 'glow').setBlendMode(ADD).setDepth(18).setScale(7.5).setTint(0xff7a20);
    sc.tweens.add({ targets: core, scale: 12, alpha: 0, duration: 520, ease: 'Cubic.easeOut', onComplete: () => core.destroy() });
    for (const [delay, tint, scale] of [[0, 0xfff09a, 9.5], [110, 0xff7a20, 10.5], [220, 0xff2a10, 11.5]]) {
      const ring = sc.add.image(x, y, 'ui', 'ring').setBlendMode(ADD).setDepth(18).setScale(0.25).setTint(tint).setAlpha(0.95);
      sc.tweens.add({ targets: ring, scale, alpha: 0, delay, duration: 680, ease: 'Cubic.easeOut', onComplete: () => ring.destroy() });
    }
    S.sparks.explode(60, x, y);
  }

  function onKill(res, mine) {
    const sc = S.scene;
    const f = S.fishes.get(res.fishId);
    const boss = res.tier === 'boss';
    const miki = res.type === 'miki';
    const big = boss || miki || res.totalMult >= 30;
    if (mine) {
      S.lastWin = res.payout;
      S.shownWin = 0;
    }
    if (f && f.x > -500) {
      const pos = catchFish(f);
      burst(pos.x, pos.y, big);
      const own = res.bet * res.mult;
      floatText(pos.x, pos.y - 10, '+' + fmt(own), clamp(34 + Math.sqrt(res.mult) * 4.5, 36, 84));
      if (!mine && res.by) floatText(pos.x, pos.y - 52, String(res.by), 26);
      coins(pos.x, pos.y, clamp(Math.round(3 + res.mult * 0.45), 3, 22), mine);
      Sfx.kill(res.tier);
      Sfx.coins(3 + res.mult / 3);

      if (miki) mikiBlastFx(pos.x, pos.y);
      if (res.chain && res.chain.length) {
        if (miki) {
          // Whole-table shockwave ripples outward through the sorted targets.
        } else if (res.type === 'crab') {
          Sfx.boom();
          sc.cameras.main.shake(260, 0.008);
          const ex = sc.add.image(pos.x, pos.y, 'ui', 'ring').setBlendMode(ADD).setDepth(18).setScale(0.3).setTint(0xff8a3a);
          sc.tweens.add({ targets: ex, scale: 3.4, alpha: 0, duration: 520, ease: 'Cubic.easeOut', onComplete: () => ex.destroy() });
        } else {
          Sfx.zap();
        }
        const totalChain = res.chain.length;
        res.chain.forEach((c, i) => {
          const cf = S.fishes.get(c.fishId);
          if (!cf) return;
          cf.flashUntil = performance.now() + 2000;
          if (!miki && res.type !== 'crab') bolt(pos.x, pos.y, cf.x, cf.y);
          const stepDelay = miki
            ? Math.round(90 + (i / Math.max(1, totalChain - 1)) * 460)
            : 140 + i * 70;
          sc.time.delayedCall(stepDelay, () => {
            if (cf.dead) return;
            const p = catchFish(cf);
            burst(p.x, p.y, miki && c.mult >= 6);
            floatText(p.x, p.y - 10, '+' + fmt(c.payout), miki ? 34 : 38);
            coins(p.x, p.y, clamp(Math.round(2 + c.mult * (miki ? 0.25 : 0.4)), 2, miki ? 6 : 10), mine);
          });
        });
      }
    } else {
      if (miki && sc) mikiBlastFx(W / 2, H / 2);
      if (res.chain) {
        for (const c of res.chain) {
          const cf = S.fishes.get(c.fishId);
          if (cf) destroyFish(cf);
        }
      }
    }
    if (big && mine) bigWin(res.payout, boss ? 'BOSS CAUGHT!' : miki ? 'MIKI BOMB!' : 'BIG WIN!');
    else if (miki && !mine) banner('MIKI BOMB!', `${res.by || 'Player'} blew up the table · +${fmt(res.payout)}`);
  }

  function bigWin(amount, headline = 'BIG WIN!') {
    const sc = S.scene;
    Sfx.bigWin();
    sc.cameras.main.shake(300, 0.006);
    sc.cameras.main.flash(220, 255, 240, 180);
    if (S.bigWinBox) S.bigWinBox.destroy();
    const box = sc.add.container(W / 2, 400).setDepth(50).setScale(0.2);
    S.bigWinBox = box;
    const aura = sc.add.image(0, 0, 'ui', 'aura').setBlendMode(ADD).setScale(2.3);
    const ban = sc.add.image(0, -6, 'ui', 'banner');
    const title = text(0, -12, headline, 62, '#ffffff', '#6a0a16', 9);
    const amt = gold(text(0, 104, '+0', 110, '#ffd23a', '#6a2c00', 14));
    box.add([aura, ban, title, amt]);
    sc.tweens.add({ targets: aura, angle: 360, duration: 6000, repeat: -1 });
    sc.tweens.add({ targets: box, scale: 1, duration: 320, ease: 'Back.easeOut' });
    const count = { v: 0 };
    sc.tweens.add({ targets: count, v: amount, duration: 1100, ease: 'Cubic.easeOut', onUpdate: () => amt.setText('+' + fmt(count.v)) });
    coins(W / 2, 420, 22, true);
    sc.tweens.add({
      targets: box, alpha: 0, scale: 1.15, delay: 2300, duration: 350,
      onComplete: () => { if (S.bigWinBox === box) S.bigWinBox = null; box.destroy(); },
    });
  }

  function banner(msg, sub) {
    const sc = S.scene;
    if (S.bannerBox) S.bannerBox.destroy();
    const box = sc.add.container(-500, 150).setDepth(45);
    S.bannerBox = box;
    box.add(sc.add.image(0, 0, 'ui', 'banner').setScale(0.92));
    box.add(text(0, sub ? -16 : -4, msg, 50, '#ffffff', '#6a0a16', 8));
    if (sub) box.add(text(0, 24, sub, 24, '#ffe27a', '#6a0a16', 5));
    sc.tweens.add({ targets: box, x: W / 2, duration: 380, ease: 'Back.easeOut' });
    sc.tweens.add({
      targets: box, x: W + 500, delay: 2100, duration: 320, ease: 'Cubic.easeIn',
      onComplete: () => { if (S.bannerBox === box) S.bannerBox = null; box.destroy(); },
    });
  }

  // ------------------------------------------------------------------ HUD

  function setBet(i) {
    S.betIdx = (i + S.bets.length) % S.bets.length;
    const bet = S.bets[S.betIdx];
    localStorage.setItem('fish_bet', String(bet));
    if (!S.scene) return;
    S.tBet.setText(String(bet));
    if (S.socket) S.socket.emit('bet', { bet });
    const tier = tierOf(bet);
    if (S.cannonTier !== tier) {
      S.cannonTier = tier;
      S.cannon.setFrame('cannon_' + tier);
      S.cannon.setScale(CANNON_SCALE * 1.25);
      S.scene.tweens.add({ targets: S.cannon, scale: CANNON_SCALE, duration: 220, ease: 'Back.easeOut' });
    }
  }

  function refreshToggles() {
    if (S.bSound) S.bSound.ico.setFrame(Sfx.isMuted() ? 'ico_sound_off' : 'ico_sound_on');
    $('m-sound').textContent = Sfx.isMuted() ? 'ድምጽ ጠፍቷል' : 'ድምጽ በርቷል';
  }

  function mkButton(x, y, r, color, icon, onTap, label) {
    const sc = S.scene;
    const img = sc.add.image(x, y, 'ui', 'btn_' + color).setDepth(24).setScale(r / 52);
    const ico = sc.add.image(x, y - (label ? r * 0.14 : 0), 'ui', 'ico_' + icon).setDepth(25).setScale((r / 44) * (label ? 0.82 : 1));
    const txt = label ? text(x, y + r * 0.5, label, Math.round(r * 0.36), '#ffffff', '#04163a', 4).setDepth(25) : null;
    const b = { x, y, r, img, ico, txt, onTap, base: r / 52 };
    S.buttons.push(b);
    return b;
  }

  // Centre of my dock. My cannon (S.cfg.cannon) sits on the dock's turret
  // plate, so the dock moves with it.
  function dockCenter() {
    const D = S.atlas.dock;
    return { x: S.cfg.cannon.x, y: S.cfg.cannon.y - D.pivotY * DOCK_SCALE };
  }

  // One request id per click. The server stores it with the move, so a retry
  // or double tap with the same id never moves credit twice.
  function creditRequestId() {
    S.creditSeq += 1;
    return `fish-${S.sid}${Date.now().toString(36)}-${S.creditSeq.toString(36)}`;
  }

  function showCreditValues(shown) {
    if (S.tCredit) fitNumber(S.tCredit, fmt(S.serverBalance), S.creditMaxW);
    if (typeof shown === 'number') S.shownBalance = shown;
  }

  async function refreshCreditState() {
    try {
      const r = await fetch('/api/fish/state', {
        headers: { Authorization: 'Bearer ' + apiToken() },
      });
      if (!r.ok) return;
      const d = await r.json();
      if (typeof d.fishPoints === 'number') {
        S.serverBalance = d.fishPoints;
        S.shownBalance = d.fishPoints;
      }
      if (typeof d.balance === 'number') S.accountBalance = d.balance;
      showCreditValues(S.shownBalance);
    } catch {
      // Keep the values we already have.
    }
  }

  // Move money between the shared player account (ETB) and Fish credit.
  // Confirm over the live WebSocket before updating CREDIT so the player
  // never fires against unconfirmed optimistic points and gets stopped.
  async function moveCredit(kind) {
    if (S.creditBusy) return;
    const requestId = creditRequestId();
    S.creditBusy = true;
    S.creditBusyKind = kind;
    const clicked = kind === 'in' ? S.btnCreditIn : S.btnCreditOut;
    if (clicked && clicked.ico) clicked.ico.setText('…');

    const callCreditRpc = () => {
      if (S.socket && S.socket.connected) {
        return new Promise((resolve) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) { done = true; resolve({ ok: false, error: 'Connection timed out' }); }
          }, 12000);
          S.socket.emit('credit', { kind, requestId }, (res) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(res || { ok: false, error: 'Could not move credit' });
          });
        });
      }
      return fetch(kind === 'in' ? '/api/fish/credit-in' : '/api/fish/credit-out', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken(),
          'Content-Type': 'application/json',
          'Idempotency-Key': requestId,
        },
        body: JSON.stringify({ requestId }),
      }).then(async (r) => {
        const body = await r.json().catch(() => ({}));
        return r.ok ? { ok: true, ...body } : { ok: false, error: body.error || 'Could not move credit' };
      });
    };

    try {
      const d = await callCreditRpc();
      if (!d || !d.ok) {
        Sfx.error();
        toast((d && d.error) || 'Could not move credit', '#ff9a8a');
        void refreshCreditState();
        return;
      }
      S.serverBalance = Number(d.fishPoints || 0);
      S.accountBalance = Number(d.balance || 0);
      showCreditValues(S.serverBalance);
      Sfx.coins(4);
      toast(
        kind === 'in'
          ? `+${d.moved} credit added from account (${d.moved} ETB)`
          : `${d.moved} credit sent to account (${d.moved} ETB)`,
        '#8dff8a',
      );
      postToParent({ type: 'fish:balance' });
    } catch {
      Sfx.error();
      toast('Connection failed', '#ff9a8a');
      void refreshCreditState();
    } finally {
      S.creditBusy = false;
      S.creditBusyKind = null;
      if (S.btnCreditIn && S.btnCreditIn.ico) S.btnCreditIn.ico.setText('+' + S.credit.addPoints);
      if (S.btnCreditOut && S.btnCreditOut.ico) S.btnCreditOut.ico.setText('\u2212' + S.credit.outPoints);
    }
  }

  // A small pill button with text. Different shape and colour from the round
  // blue gun bet +/- buttons near the cannon.
  function mkCreditBtn(x, y, w, h, label, fill, stroke, onTap) {
    const sc = S.scene;
    const c = sc.add.container(x, y).setDepth(28);
    const g = sc.add.graphics();
    g.fillStyle(0x000000, 0.35);
    g.fillRoundedRect(-w / 2, -h / 2 + 3, w, h, h / 2);
    g.fillStyle(fill, 1);
    g.fillRoundedRect(-w / 2, -h / 2, w, h, h / 2);
    g.lineStyle(3, stroke, 1);
    g.strokeRoundedRect(-w / 2, -h / 2, w, h, h / 2);
    const t = text(0, -1, label, 22, '#ffffff', '#2a0508', 4);
    c.add([g, t]);
    const b = {
      x, y, r: Math.max(w, h) / 2,
      rect: { x: x - w / 2, y: y - h / 2, w, h },
      img: c, ico: t, onTap, base: 1,
    };
    S.buttons.push(b);
    return b;
  }

  function buildHud() {
    const sc = S.scene;
    const c = S.cfg.cannon; // my cannon at the bottom centre (my seat in my view)
    const D = S.atlas.dock;
    const k = DOCK_SCALE;
    const dc = dockCenter();
    const hx = dc.x;
    const dy = dc.y;
    sc.add.image(hx, dy, 'ui', 'dock').setDepth(20).setScale(k);
    S.cannon = sc.add.image(c.x, c.y, 'ui', 'cannon_1').setDepth(22).setScale(CANNON_SCALE);
    S.cannonTier = 1;
    S.muzzle = sc.add.image(0, 0, 'ui', 'muzzle').setBlendMode(ADD).setDepth(23).setVisible(false);
    S.aimLine = sc.add.graphics().setDepth(8);

    const wy = dy + (D.winY + D.winH / 2) * k;
    const cl = hx + (-D.winX - D.winW) * k;
    const wl = hx + D.winX * k;
    const bw = D.winW * k;
    text(cl + 11, wy - 11, 'CREDIT', 16, '#8ff6ff', '#3a0612', 3).setOrigin(0, 0.5).setDepth(26);
    S.tCredit = gold(text(cl + bw - 11, wy + 2, '0', 30, '#ffd23a', '#3a0a00', 5)).setOrigin(1, 0.5).setDepth(26);
    S.tCredit.baseScale = 1;
    S.creditPos = { x: cl + bw / 2, y: wy };
    S.creditMaxW = bw - 76;
    text(wl + 11, wy - 11, 'WIN', 16, '#ffe27a', '#04122e', 3).setOrigin(0, 0.5).setDepth(26);
    S.tWin = gold(text(wl + bw - 11, wy + 2, '0', 30, '#ffd23a', '#04122e', 5)).setOrigin(1, 0.5).setDepth(26);
    S.winW = bw;
    S.winMaxW = bw - 64;
    S.tBet = text(hx, dy + (D.plateY + 1) * k, '1', 20, '#ffe27a', '#2a0508', 3).setDepth(26);

    // Credit controls sit above the CREDIT box, apart from the gun bet +/-.
    const creditCx = cl + bw / 2;
    const creditBtnY = wy - 48;
    text(creditCx, creditBtnY - 42, 'ACCOUNT', 12, '#bfe6ff', '#04122e', 3).setOrigin(0.5, 0.5).setDepth(27);
    S.btnCreditIn = mkCreditBtn(creditCx - 55, creditBtnY, 104, 40, '+' + S.credit.addPoints, 0x1f9d3a, 0xffe27a, () => moveCredit('in'));
    S.btnCreditOut = mkCreditBtn(creditCx + 55, creditBtnY, 104, 40, '\u2212' + S.credit.outPoints, 0xb23a1f, 0xffe27a, () => moveCredit('out'));

    mkButton(hx - D.btnX * k, dy + D.btnY * k, 28, 'blue', 'minus', () => setBet(S.betIdx - 1));
    mkButton(hx + D.btnX * k, dy + D.btnY * k, 28, 'blue', 'plus', () => setBet(S.betIdx + 1));
    // Sound and menu sit in the top-right corner; the mode badge sits in the
    // top-left corner. The middle of the top side is for a player's station.
    S.bSound = mkButton(W - 170, 64, 32, 'dark', 'sound_on', () => {
      Sfx.setMuted(!Sfx.isMuted());
      refreshToggles();
    });
    mkButton(W - 74, 64, 32, 'dark', 'menu', () => openModal('menu'));
    S.tName = text(cl, dy - (D.h / 2) * k - 12, S.me.username, 20, '#dff3ff', '#04163a', 4).setOrigin(0, 0.5).setDepth(26).setAlpha(0.9);

    S.hint = text(W / 2, 560, 'TAP AND HOLD TO SHOOT', 46, '#ffffff', '#04163a', 8).setDepth(41);
    sc.tweens.add({ targets: S.hint, alpha: 0.35, duration: 700, yoyo: true, repeat: -1 });
    refreshToggles();
  }

  function fitNumber(t, str, maxW) {
    t.setScale(1);
    t.setText(str);
    t.baseScale = t.width > maxW ? maxW / t.width : 1;
    t.setScale(t.baseScale);
  }

  function updateHud(dt, time) {
    const c = S.cfg.cannon;
    const creditLocked = S.creditBusy;
    if (S.btnCreditIn) {
      S.btnCreditIn.disabled = creditLocked;
      S.btnCreditIn.img.setAlpha(creditLocked ? 0.42 : S.accountBalance >= S.credit.addPoints * 100 ? 1 : 0.45);
    }
    if (S.btnCreditOut) {
      S.btnCreditOut.disabled = creditLocked;
      S.btnCreditOut.img.setAlpha(creditLocked ? 0.42 : S.serverBalance - S.pendingBet >= S.credit.outPoints ? 1 : 0.45);
    }
    // credit: goes down at once, counts up on a win
    const target = Math.max(0, S.serverBalance - S.pendingBet);
    if (S.shownBalance !== target) {
      const before = Math.round(S.shownBalance);
      if (S.shownBalance < 0 || target < S.shownBalance) S.shownBalance = target;
      else {
        S.shownBalance += Math.max(1, (target - S.shownBalance) * Math.min(1, dt * 7));
        if (S.shownBalance > target) S.shownBalance = target;
      }
      if (Math.round(S.shownBalance) !== before) fitNumber(S.tCredit, fmt(S.shownBalance), S.creditMaxW);
    } else if (S.tCredit.scale > S.tCredit.baseScale) {
      S.tCredit.setScale(Math.max(S.tCredit.baseScale, S.tCredit.scale - dt * 0.8));
    }
    if (S.shownWin !== S.lastWin) {
      const before = Math.round(S.shownWin);
      if (S.shownWin < 0) S.shownWin = S.lastWin;
      else {
        S.shownWin += Math.max(1, (S.lastWin - S.shownWin) * Math.min(1, dt * 7));
        if (S.shownWin > S.lastWin) S.shownWin = S.lastWin;
      }
      if (Math.round(S.shownWin) !== before) fitNumber(S.tWin, fmt(S.shownWin), S.winMaxW);
    }

    // cannon follows the aim
    S.recoil = Math.max(0, S.recoil - dt * 110);
    S.cannon.setPosition(c.x - Math.cos(S.aim) * S.recoil, c.y - Math.sin(S.aim) * S.recoil);
    S.cannon.rotation = S.aim + Math.PI / 2;
  }

  // ---------------------------------------------------------------- input

  function buttonAt(p) {
    for (const b of S.buttons) {
      if (b.rect) {
        const pad = 10;
        if (
          p.x >= b.rect.x - pad && p.x <= b.rect.x + b.rect.w + pad &&
          p.y >= b.rect.y - pad && p.y <= b.rect.y + b.rect.h + pad
        ) return b;
      } else if (Math.hypot(p.x - b.x, p.y - b.y) <= b.r + 14) return b;
    }
    return null;
  }

  // True for the own dock and for the other players' station cards. Taps
  // there never aim or fire (and their + / - buttons are not in S.buttons).
  function inDock(p) {
    const D = S.atlas.dock;
    const dc = dockCenter();
    const halfW = (D.w / 2) * DOCK_SCALE;
    if (p.y > dc.y - (D.h / 2) * DOCK_SCALE && Math.abs(p.x - dc.x) < halfW) return true;
    if (Math.hypot(p.x - S.cfg.cannon.x, p.y - S.cfg.cannon.y) < 100) return true;
    const k = OTHER_DOCK_SCALE;
    for (const o of S.others.values()) {
      const c = o.side;
      const vertical = c.id === 'left' || c.id === 'right';
      const hw = (vertical ? D.h / 2 : D.w / 2) * k;
      const hh = (vertical ? D.w / 2 : D.h / 2) * k;
      const cx = c.id === 'left' ? c.x + D.pivotY * k : c.id === 'right' ? c.x - D.pivotY * k : c.x;
      const cy = vertical ? c.y : c.y - D.pivotY * k;
      if (Math.abs(p.x - cx) <= hw && Math.abs(p.y - cy) <= hh) return true;
      if (Math.hypot(p.x - c.x, p.y - c.y) < 70) return true;
    }
    return false;
  }

  function aimAt(p) {
    const c = S.cfg.cannon;
    S.aim = clampAim(Math.atan2(p.y - c.y, p.x - c.x));
  }

  function bindInput() {
    stage.addEventListener('pointerdown', (e) => {
      Sfx.unlock();
      if (e.target.closest('.modal, #mode-badge')) return;
      e.preventDefault();
      if (!S.scene || !S.cannon) return;
      const p = toWorld(e.clientX, e.clientY);
      const b = buttonAt(p);
      if (b) {
        if (b.disabled) return;
        Sfx.click();
        b.img.setScale(b.base * 0.9);
        S.scene.tweens.add({ targets: b.img, scale: b.base, duration: 160, ease: 'Back.easeOut' });
        b.onTap();
        return;
      }
      if (inDock(p)) return;
      aimAt(p);
      S.firing = true;
      S.firePid = e.pointerId;
      try { stage.setPointerCapture(e.pointerId); } catch { /* not needed */ }
    });
    stage.addEventListener('pointermove', (e) => {
      if (!S.cannon || S.modal) return;
      if (S.firing && e.pointerId === S.firePid && e.pointerType !== 'mouse' && e.buttons === 0) {
        stop(e);
        return;
      }
      if (S.firing ? e.pointerId !== S.firePid : e.pointerType !== 'mouse') return;
      const p = toWorld(e.clientX, e.clientY);
      if (!S.firing && inDock(p)) return;
      aimAt(p);
    });
    const stop = (e) => {
      if (!S.firing && S.firePid === null) return;
      if (e && e.pointerId !== undefined && S.firePid !== 'key' && e.pointerId !== S.firePid) return;
      S.firing = false;
      S.firePid = null;
    };
    const stopTouch = () => {
      if (S.firePid === 'key') return;
      S.firing = false;
      S.firePid = null;
    };
    stage.addEventListener('pointerup', stop);
    stage.addEventListener('pointercancel', stop);
    stage.addEventListener('lostpointercapture', stop);
    // A long hold can drop pointer capture on some phones. Listen for the
    // release on the whole window too, so shooting always stops on let go.
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('touchend', stopTouch, true);
    window.addEventListener('touchcancel', stopTouch, true);
    window.addEventListener('blur', () => { S.firing = false; S.firePid = null; });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && S.firePid !== 'key') { S.firing = false; S.firePid = null; }
    });
    document.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('gesturestart', (e) => e.preventDefault());

    // Keyboard for desktop: space = shoot, left/right = bet.
    const keys = new Set();
    window.addEventListener('keydown', (e) => {
      if (S.modal) {
        if (e.code === 'Escape') closeModal();
        return;
      }
      if (keys.has(e.code)) return;
      keys.add(e.code);
      Sfx.unlock();
      if (e.code === 'Space') {
        e.preventDefault();
        S.firing = true;
        S.firePid = 'key';
      } else if (e.code === 'ArrowLeft' || e.code === 'Minus') setBet(S.betIdx - 1);
      else if (e.code === 'ArrowRight' || e.code === 'Equal') setBet(S.betIdx + 1);
      else if (e.code === 'Escape') openModal('menu');
    });
    window.addEventListener('keyup', (e) => {
      keys.delete(e.code);
      if (e.code === 'Space' && S.firePid === 'key') {
        S.firing = false;
        S.firePid = null;
      }
    });
  }

  // --------------------------------------------------------------- menus

  function openModal(id) {
    if (S.modal) $(S.modal).classList.remove('show');
    S.modal = id;
    S.firing = false;
    $(id).classList.add('show');
  }

  function closeModal() {
    if (S.modal) $(S.modal).classList.remove('show');
    S.modal = null;
  }

  let copyResetTimer = 0;

  // Copy the table code on phones without the Clipboard API (plain http LAN).
  function copyBySelect(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-1000px';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function notice(title, msg, btn, onBtn, code) {
    $('notice-title').textContent = title;
    $('notice-text').textContent = msg;
    const row = $('notice-code');
    if (row) row.hidden = !code;
    if (code) {
      $('notice-code-value').textContent = code;
      $('notice-copy-text').textContent = 'Copy';
      $('notice-copy').classList.remove('done');
    }
    const b = $('notice-btn');
    b.textContent = btn;
    b.hidden = !btn;
    b.onclick = onBtn || closeModal;
    openModal('notice');
  }

  function buildPaytable() {
    const grid = $('pay-grid');
    if (grid.childElementCount) return;
    const order = Object.entries(S.types).sort((a, b) => {
      const rank = (t) => (t.tier === 'boss' ? 2 : t.tier === 'special' ? 1 : 0);
      return rank(a[1]) - rank(b[1]) || a[1].mult - b[1].mult;
    });
    for (const [key, t] of order) {
      const meta = S.atlas.fish[key];
      if (!meta) continue;
      const card = document.createElement('div');
      card.className = 'pay-card' + (t.tier === 'boss' ? ' wide' : '');
      const pic = document.createElement('div');
      pic.className = 'pay-pic';
      const cv = document.createElement('canvas');
      cv.width = meta.w;
      cv.height = meta.h;
      cv.getContext('2d').drawImage(S.scene.textures.get('fish_' + key).getSourceImage(), 0, 0, meta.w, meta.h, 0, 0, meta.w, meta.h);
      pic.appendChild(cv);
      const name = document.createElement('div');
      name.className = 'pay-name';
      name.textContent = t.name;
      const mult = document.createElement('div');
      mult.className = 'pay-mult';
      mult.textContent = t.multMin ? `x${t.multMin} - x${t.multMax}` : 'x' + t.mult;
      card.append(pic, name, mult);
      if (t.wholeTable || t.aoe) {
        card.classList.add('has-tag');
        if (t.wholeTable) card.classList.add('miki');
        const tag = document.createElement('div');
        tag.className = 'pay-tag';
        tag.textContent = t.wholeTable ? 'All table · Hard' : `+ up to ${t.aoe} fish`;
        card.appendChild(tag);
      }
      grid.appendChild(card);
    }
  }

  const TYPE_NAMES = {
    bet: 'Bet', win: 'Win', refund: 'Refund', credit_in: 'From account', credit_out: 'To account',
  };
  let histPage = 0;
  let histBets = false; // bets are one row per shot, so they are hidden at first

  async function loadHistory(page) {
    const list = $('hist-list');
    const limit = 9;
    histPage = Math.max(0, page);
    list.textContent = '';
    try {
      const r = await fetch(`/api/fish/history?limit=${limit}&offset=${histPage * limit}${histBets ? '' : '&skip=bet'}`, {
        headers: { Authorization: 'Bearer ' + apiToken() },
      });
      const d = await r.json();
      const rows = d.history || [];
      if (!rows.length) {
        const e = document.createElement('div');
        e.className = 'hist-empty';
        e.textContent = 'No entries yet.';
        list.appendChild(e);
      }
      for (const t of rows) {
        const row = document.createElement('div');
        row.className = 'hist-row';
        const cell = (cls, str) => {
          const s = document.createElement('span');
          s.className = cls;
          s.textContent = str; // text only: notes can come from other people
          row.appendChild(s);
        };
        cell('t', TYPE_NAMES[t.type] || t.type);
        cell('n', t.note || '');
        cell('d', new Date(t.created_at).toLocaleString());
        cell('a ' + (t.amount >= 0 ? 'pos' : 'neg'), (t.amount > 0 ? '+' : '') + fmt(t.amount));
        list.appendChild(row);
      }
      const pages = Math.max(1, Math.ceil((d.total || 0) / limit));
      $('hist-page').textContent = `Page ${histPage + 1} of ${pages}`;
      $('hist-prev').disabled = histPage === 0;
      $('hist-next').disabled = histPage >= pages - 1;
    } catch {
      list.textContent = 'Could not load the history.';
    }
  }

  function bindMenus() {
    const changeTable = (msg) => {
      if (!S.socket) return;
      S.socket.emit('join', msg, (res) => {
        if (!res || res.error) {
          toast((res && res.error) || 'Could not change table', '#ff9a8a');
          return;
        }
        closeModal();
        if (msg.mode === 'solo') {
          toast('Solo table · only you');
        } else if (msg.mode === 'random') {
          const n = (res.players || []).length;
          toast(n > 1 ? `Random multiplayer table · ${n} players` : 'Random table opened · waiting for players', '#8ff6ff');
        } else if (msg.mode === 'create') {
          notice('PRIVATE TABLE', 'Share this code with friends. They open the menu and tap "Join table with code".', 'OK', closeModal, res.code);
        } else if (msg.mode === 'join') {
          toast(`Joined private table ${res.code} · ${(res.players || []).length}/${res.maxSeats} players`);
        }
      });
    };
    const tryCode = () => {
      const code = $('code-input').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length !== 4) {
        $('code-err').textContent = 'Enter the 4-letter table code.';
        return;
      }
      if (!S.socket) return;
      S.socket.emit('join', { mode: 'join', code }, (res) => {
        if (!res || res.error) {
          $('code-err').textContent = (res && res.error) || 'Could not join this table.';
          return;
        }
        closeModal();
        toast(`Joined private table ${res.code} · ${(res.players || []).length}/${res.maxSeats} players`, '#8ff6ff');
      });
    };
    $('m-solo').onclick = () => changeTable({ mode: 'solo' });
    $('m-quick').onclick = () => changeTable({ mode: 'random' });
    $('m-create').onclick = () => changeTable({ mode: 'create' });
    $('m-join').onclick = () => {
      $('code-input').value = '';
      $('code-err').textContent = '';
      openModal('joincode');
      setTimeout(() => { try { $('code-input').focus(); } catch { /* no keyboard */ } }, 60);
    };
    $('code-go').onclick = tryCode;
    $('code-input').addEventListener('input', () => {
      const el = $('code-input');
      el.value = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    });
    $('code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); tryCode(); }
    });
    $('mode-badge').onclick = () => { if (S.ready) openModal('menu'); };
    $('notice-copy').onclick = async () => {
      const code = ($('notice-code-value').textContent || '').trim();
      if (!code) return;
      let ok = false;
      if (navigator.clipboard && window.isSecureContext) {
        try {
          await navigator.clipboard.writeText(code);
          ok = true;
        } catch { ok = false; }
      }
      if (!ok) ok = copyBySelect(code);
      const btn = $('notice-copy');
      $('notice-copy-text').textContent = ok ? 'Copied' : 'Copy failed';
      btn.classList.toggle('done', ok);
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        $('notice-copy-text').textContent = 'Copy';
        btn.classList.remove('done');
      }, 1600);
    };
    $('m-close').onclick = closeModal;
    $('m-pay').onclick = () => {
      buildPaytable();
      openModal('paytable');
    };
    $('m-history').onclick = () => {
      openModal('history');
      loadHistory(0);
    };
    $('hist-prev').onclick = () => loadHistory(histPage - 1);
    $('hist-next').onclick = () => loadHistory(histPage + 1);
    $('hist-bets').onclick = () => {
      histBets = !histBets;
      $('hist-bets').textContent = histBets ? 'Hide bets' : 'Show bets';
      loadHistory(0);
    };
    $('m-sound').onclick = () => {
      Sfx.setMuted(!Sfx.isMuted());
      refreshToggles();
    };
    $('m-full').onclick = async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else {
          await document.documentElement.requestFullscreen();
          if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
        }
      } catch { /* the browser said no */ }
      closeModal();
      refit();
    };
    const exitBtn = $('m-exit');
    if (exitBtn) exitBtn.onclick = exitToLobby;
    for (const b of document.querySelectorAll('[data-close]')) b.onclick = closeModal;
    for (const m of document.querySelectorAll('.modal')) {
      m.addEventListener('pointerdown', () => Sfx.unlock());
    }
  }

  // --------------------------------------------------------------- socket

  function clearTable() {
    for (const f of [...S.fishes.values()]) destroyFish(f);
    for (const b of [...S.bullets]) dropBullet(b);
    clearGhosts();
    S.pendingBet = 0;
  }

  // My seat decides how the shared table is turned in my view. If the seat
  // changes, turn the fish paths into the new view.
  function setSeat(seat) {
    const s = typeof seat === 'number' && seat >= 0 && seat < 4 ? seat : 0;
    if (s === S.seat) return;
    S.seat = s;
    for (const f of S.fishes.values()) f.path = localPath(f.wp);
  }

  function connect() {
    const socket = io('/fish', { auth: { token: apiToken() }, transports: ['websocket', 'polling'] });
    S.socket = socket;
    socket.on('connect', () => {
      S.clock.bestRtt = Infinity;
      syncClock();
    });
    if (!clockTimer) {
      clockTimer = setInterval(syncClock, 4000);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) syncClock();
      });
    }

    socket.on('init', (d) => {
      clearTable();
      S.types = d.fishTypes;
      S.bets = d.bets;
      Object.assign(S.cfg, d.cfg);
      // Seed the clock from init, so even the first shot has a server time.
      // The ping reply refines it to remove the one-way network delay.
      if (S.clock.offset == null && Number.isFinite(Number(d.serverNow))) {
        S.clock.offset = Number(d.serverNow) - performance.now();
        S.clock.bestRtt = Infinity;
        S.clock.at = performance.now();
      }
      S.serverBalance = d.balance;
      S.accountBalance = Number(d.accountBalance || 0);
      if (d.credit) S.credit = d.credit;
      S.mode = d.mode || 'solo';
      S.code = d.code || null;
      S.players = d.players || [];
      S.maxSeats = d.maxSeats || 1;
      S.seat = typeof d.seat === 'number' ? d.seat : 0;
      S.seatList = d.seats || [];
      if (d.cannon) S.cfg.cannon = { x: d.cannon.x, y: d.cannon.y };
      updateRoomUi();
      if (!S.cannon) {
        buildHud();
        placeCornerButtons();
      } else S.cannon.setPosition(S.cfg.cannon.x, S.cfg.cannon.y);
      syncOthers();
      const saved = S.bets.indexOf(Number(localStorage.getItem('fish_bet')));
      let i = saved >= 0 ? saved : 0;
      while (i > 0 && S.bets[i] > d.balance) i--;
      setBet(i);
      for (const f of d.fishes) addFish(f);
      S.ready = true;
      $('loading').classList.add('hide');
      if (S.modal === 'notice' && S.lost) closeModal();
      S.lost = false;
      $('who').textContent = `${d.user.username}`;
      S.me = { ...(S.me || {}), username: d.user.username };
      maybeRejoin();
    });
    // The server moved this player to another table (solo, random or code).
    socket.on('table', (d) => {
      clearTable();
      S.mode = d.mode || 'solo';
      S.code = d.code || null;
      S.players = d.players || [];
      S.maxSeats = d.maxSeats || 1;
      S.seat = typeof d.seat === 'number' ? d.seat : 0;
      S.seatList = d.seats || [];
      if (d.cannon) S.cfg.cannon = { x: d.cannon.x, y: d.cannon.y };
      S.aim = -Math.PI / 2;
      if (S.cannon) S.cannon.setPosition(S.cfg.cannon.x, S.cfg.cannon.y);
      for (const f of d.fishes || []) addFish(f);
      updateRoomUi();
      saveTablePref();
      S.ready = true;
      syncOthers();
    });
    socket.on('seat', (d) => {
      S.mode = d.mode || S.mode;
      S.code = d.code || null;
      S.players = d.players || [];
      S.seatList = d.seats || [];
      S.maxSeats = d.maxSeats || S.maxSeats;
      // This message goes to the whole table, so read my own seat from the list.
      const mine = S.seatList.find((p) => p && S.me && p.name === S.me.username);
      if (mine && typeof mine.seat === 'number') setSeat(mine.seat);
      updateRoomUi();
      saveTablePref();
      syncOthers();
    });
    socket.on('tableMsg', ({ text }) => { if (text) toast(text, '#8ff6ff'); });
    socket.on('spawn', (f) => S.ready && addFish(f));
    socket.on('despawn', ({ id }) => {
      const f = S.fishes.get(id);
      if (f) destroyFish(f);
    });
    socket.on('kill', (res) => onKill(res, false));
    socket.on('hitfx', (d) => onHitFx(d));
    socket.on('shot', (d) => otherShot(d));
    // Another player's points, bet or last win changed.
    socket.on('player', (p) => {
      if (!p || !p.name) return;
      const list = S.seatList || [];
      const i = list.findIndex((x) => x && x.name === p.name && x.seat === p.seat);
      if (i >= 0) list[i] = { ...list[i], ...p };
      syncOthers();
    });
    socket.on('balance', ({ balance, accountBalance }) => {
      S.serverBalance = balance;
      if (accountBalance !== undefined) S.accountBalance = Number(accountBalance || 0);
    });
    socket.on('boss', (d) => {
      Sfx.alarm();
      banner((d.name || 'BOSS').toUpperCase() + '!', 'Big prize fish on the table');
    });
    socket.on('miki', () => {
      Sfx.mikiSpawn();
      if (S.scene) {
        S.scene.cameras.main.shake(320, 0.004);
        S.scene.cameras.main.flash(260, 255, 90, 40);
      }
      banner('MIKI BOMB!', 'Blows up the whole table · Hard target');
    });
    socket.on('special', (d) => toast((d.name || 'Special fish') + ' is here!', '#8ff6ff'));
    socket.on('wave', () => {
      Sfx.wave();
      banner('FISH WAVE!', 'Many fish are coming');
    });
    // A big wave washes every fish off the table; new, higher-level fish
    // swim in after it. The server sends the new fish as normal spawns.
    socket.on('wash', (d) => {
      Sfx.wash();
      banner('WAVE WASH!', (d && d.sub) || 'New fish are coming');
      waveWash();
    });
    socket.on('kicked', ({ reason }) => {
      S.kicked = true;
      notice('STOPPED', reason || 'You were removed from the game.', 'OK', exitToLobby);
    });
    socket.on('disconnect', () => {
      S.ready = false;
      S.firing = false;
      refreshToggles();
      clearTable();
      if (!S.kicked) {
        S.lost = true;
        notice('CONNECTION LOST', 'Trying to connect again… Bets for shots in the water are given back.', '', null);
      }
    });
    socket.on('connect_error', (err) => {
      const m = err && err.message;
      if (m === 'unauthorized' || m === 'auth failed' || m === 'banned') {
        $('loading').classList.add('hide');
        notice(
          m === 'banned' ? 'STOPPED' : 'SESSION ENDED',
          m === 'banned' ? 'This account is banned.' : 'Your session ended. Go back to Ethio Bingo and open Fish again.',
          'Back',
          exitToLobby,
        );
      } else $('load-text').textContent = 'Connecting…';
    });
  }

  // ---------------------------------------------------------------- scene

  function preload() {
    S.scene = this;
    this.load.on('progress', (p) => { $('load-fill').style.width = Math.round(p * 100) + '%'; });
    this.load.image('reef', '/fish/assets/reef.jpg');
    this.load.image('caustics', '/fish/assets/caustics.png');
    this.load.atlas('ui', '/fish/assets/ui.png', '/fish/assets/ui.json');
    for (const [k, f] of Object.entries(S.atlas.fish)) {
      this.load.spritesheet('fish_' + k, `/fish/assets/fish_${k}.png`, { frameWidth: f.w, frameHeight: f.h });
    }
  }

  function create() {
    const sc = this;
    S.backdrop = [];
    makeWashTextures(sc);
    const vw = W + MAX_EXTRA_X * 2;
    const vh = H + MAX_EXTRA_Y * 2;
    S.ca1 = sc.add.tileSprite(W / 2, H / 2, vw, vh, 'caustics').setBlendMode(ADD).setAlpha(0.1).setDepth(1);
    S.ca2 = sc.add.tileSprite(W / 2, H / 2, vw, vh, 'caustics').setBlendMode(ADD).setAlpha(0.07).setDepth(1);
    S.ca2.setTileScale(1.7, 1.7);
    // light rays over the fish, very soft
    S.ca3 = sc.add.tileSprite(W / 2, H / 2, vw, vh, 'caustics').setBlendMode(ADD).setAlpha(0.045).setDepth(14);
    S.ca3.setTileScale(2.6, 2.6);

    for (const [k, f] of Object.entries(S.atlas.fish)) {
      sc.anims.create({
        key: 'swim_' + k,
        frames: sc.anims.generateFrameNumbers('fish_' + k, { start: 0, end: f.frames - 1 }),
        frameRate: f.fps,
        repeat: -1,
      });
    }
    sc.anims.create({
      key: 'coin',
      frames: sc.anims.generateFrameNames('ui', { prefix: 'coin_', start: 0, end: 7 }),
      frameRate: 18,
      repeat: -1,
    });

    sc.add.particles(0, 0, 'ui', {
      frame: 'bubble',
      x: { min: 0, max: W },
      y: H + 30,
      lifespan: { min: 5000, max: 9000 },
      speedY: { min: -130, max: -60 },
      speedX: { min: -14, max: 14 },
      scale: { min: 0.25, max: 0.85 },
      alpha: { start: 0.55, end: 0 },
      frequency: 380,
    }).setDepth(13);
    S.sparks = sc.add.particles(0, 0, 'ui', {
      frame: 'spark',
      lifespan: { min: 300, max: 650 },
      speed: { min: 140, max: 460 },
      scale: { start: 1.1, end: 0 },
      alpha: { start: 1, end: 0 },
      blendMode: 'ADD',
      emitting: false,
    }).setDepth(19);

    bindInput();
    bindMenus();
    $('load-text').textContent = 'Connecting…';
    connect();
    S.sceneReady = true;
    applyWorld();
  }

  function update(time, delta) {
    const now = performance.now();
    const dt = Math.min(delta, 50) / 1000;
    S.ca1.tilePositionX += dt * 16;
    S.ca1.tilePositionY += dt * 9;
    S.ca2.tilePositionX -= dt * 11;
    S.ca2.tilePositionY += dt * 6;
    S.ca3.tilePositionX += dt * 5;
    S.ca3.tilePositionY -= dt * 7;
    if (!S.cannon) return;
    updateFish(now, time);
    if (S.firing && now >= S.nextFireAt && S.ready && !S.modal) fire(now);
    updateBullets(now, dt);
    updateGhostBullets(now, dt);
    updateHud(dt, time);
  }

  // ----------------------------------------------------------------- boot

  async function boot() {
    fit();
    const tk = apiToken();
    if (!tk) {
      $('load-text').textContent = 'Open Fish from Ethio Bingo.';
      return;
    }
    try {
      const r = await fetch('/api/fish/state', { headers: { Authorization: 'Bearer ' + tk } });
      if (!r.ok) {
        $('loading').classList.add('hide');
        notice('SESSION ENDED', 'Go back to Ethio Bingo and open Fish again.', 'Back', exitToLobby);
        return;
      }
      const d = await r.json();
      S.me = { username: d.name || 'Player' };
      S.accountBalance = Number(d.balance || 0);
      if (d.credit) S.credit = d.credit;
    } catch {
      $('load-text').textContent = 'No connection to the server.';
      return;
    }
    S.atlas = await (await fetch('/fish/assets/atlas.json')).json();
    try { await document.fonts.load('40px "Lilita One"'); } catch { /* fallback font */ }

    S.game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: 'game',
      width: view.cw,
      height: view.ch,
      backgroundColor: '#03101f',
      banner: false,
      scale: { mode: Phaser.Scale.NONE },
      input: { mouse: false, touch: false, keyboard: false, gamepad: false },
      audio: { noAudio: true },
      loader: { imageLoadType: 'HTMLImageElement' },
      render: { antialias: true, powerPreference: 'high-performance' },
      scene: { preload, create, update },
    });
  }

  if (new URLSearchParams(location.search).has('debug')) {
    window.__game = S; // for tests
    S.test = { onKill, bigWin, banner, openModal, closeModal, buildPaytable, loadHistory, setBet, notice, toWorld, view };
  }
  boot();
})();
