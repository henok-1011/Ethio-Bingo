// All game sounds are made here with the Web Audio API. There are no sound
// files to download. Sfx.unlock() must run from a tap or click, because
// browsers do not let a page play sound before the player touches it.

/* exported Sfx */

const Sfx = (() => {
  let ctx = null;
  let master = null;
  let ambience = null;
  let muted = localStorage.getItem('fish_muted') === '1';
  let noiseBuf = null;
  const last = {};

  function unlock() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.9;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 5;
      master.connect(comp);
      comp.connect(ctx.destination);
      const len = ctx.sampleRate;
      noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      startAmbience();
    }
    if (ctx.state === 'suspended') ctx.resume();
  }

  function setMuted(m) {
    muted = m;
    localStorage.setItem('fish_muted', m ? '1' : '0');
    if (master) master.gain.setTargetAtTime(m ? 0 : 0.9, ctx.currentTime, 0.03);
  }

  // Do not play the same sound many times in a few milliseconds.
  function ready(name, gapMs) {
    if (!ctx || muted) return false;
    const now = performance.now();
    if (last[name] && now - last[name] < gapMs) return false;
    last[name] = now;
    return true;
  }

  function tone({ type = 'sine', f0, f1 = f0, t = 0.1, vol = 0.2, delay = 0, attack = 0.004 }) {
    const at = ctx.currentTime + delay;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, at);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), at + t);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + t);
    o.connect(g);
    g.connect(master);
    o.start(at);
    o.stop(at + t + 0.03);
  }

  function noise({ t = 0.1, vol = 0.2, f0 = 2000, f1 = f0, q = 0.8, type = 'lowpass', delay = 0 }) {
    const at = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = type;
    flt.Q.value = q;
    flt.frequency.setValueAtTime(f0, at);
    if (f1 !== f0) flt.frequency.exponentialRampToValueAtTime(Math.max(30, f1), at + t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + t);
    src.connect(flt);
    flt.connect(g);
    g.connect(master);
    src.start(at, Math.random() * 0.5);
    src.stop(at + t + 0.03);
  }

  // Soft water sound that plays all the time.
  function startAmbience() {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = 'lowpass';
    flt.frequency.value = 420;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.13;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 180;
    lfo.connect(lfoGain);
    lfoGain.connect(flt.frequency);
    ambience = ctx.createGain();
    ambience.gain.value = 0.05;
    src.connect(flt);
    flt.connect(ambience);
    ambience.connect(master);
    src.start();
    lfo.start();
  }

  const api = {
    unlock,
    setMuted,
    isMuted: () => muted,

    shoot(tier = 1) {
      if (!ready('shoot', 45)) return;
      const base = [980, 820, 660][tier - 1] || 980;
      tone({ type: 'square', f0: base, f1: base * 0.32, t: 0.09, vol: 0.07 });
      tone({ type: 'sine', f0: base * 1.5, f1: base * 0.5, t: 0.07, vol: 0.09 });
      noise({ t: 0.05, vol: 0.06, f0: 5000, type: 'highpass' });
    },
    hit() {
      if (!ready('hit', 40)) return;
      noise({ t: 0.08, vol: 0.14, f0: 1600, f1: 500 });
      tone({ type: 'sine', f0: 300, f1: 170, t: 0.07, vol: 0.1 });
    },
    kill(tier = 'small') {
      if (!ready('kill', 50)) return;
      const root = tier === 'small' ? 660 : tier === 'mid' ? 587 : 523;
      tone({ type: 'triangle', f0: root, t: 0.1, vol: 0.16 });
      tone({ type: 'triangle', f0: root * 1.26, t: 0.1, vol: 0.16, delay: 0.06 });
      tone({ type: 'triangle', f0: root * 1.5, t: 0.16, vol: 0.16, delay: 0.12 });
      noise({ t: 0.12, vol: 0.07, f0: 3000, f1: 800 });
    },
    coins(n = 5) {
      if (!ready('coins', 120)) return;
      const count = Math.min(n, 10);
      for (let i = 0; i < count; i++) {
        const f = 1900 + Math.random() * 900;
        tone({ type: 'sine', f0: f, t: 0.09, vol: 0.07, delay: 0.25 + i * 0.055 });
        tone({ type: 'sine', f0: f * 1.5, t: 0.06, vol: 0.035, delay: 0.25 + i * 0.055 });
      }
    },
    bigWin() {
      if (!ready('bigwin', 800)) return;
      const notes = [523, 659, 784, 1047, 784, 1047, 1319];
      notes.forEach((f, i) => {
        tone({ type: 'square', f0: f, t: 0.16, vol: 0.07, delay: i * 0.11 });
        tone({ type: 'triangle', f0: f / 2, t: 0.18, vol: 0.12, delay: i * 0.11 });
      });
      tone({ type: 'triangle', f0: 1047, t: 0.7, vol: 0.14, delay: 0.8 });
      tone({ type: 'triangle', f0: 1319, t: 0.7, vol: 0.1, delay: 0.8 });
      tone({ type: 'triangle', f0: 1568, t: 0.7, vol: 0.1, delay: 0.8 });
      noise({ t: 0.9, vol: 0.05, f0: 7000, type: 'highpass', delay: 0.8 });
    },
    alarm() {
      if (!ready('alarm', 1500)) return;
      for (let i = 0; i < 3; i++) {
        tone({ type: 'sawtooth', f0: 520, f1: 780, t: 0.22, vol: 0.07, delay: i * 0.36 });
        tone({ type: 'sawtooth', f0: 780, f1: 520, t: 0.14, vol: 0.07, delay: i * 0.36 + 0.22 });
      }
    },
    mikiSpawn() {
      if (!ready('mikiSpawn', 1500)) return;
      // Urgent arcade alert + deep sub-bass bomb thump
      tone({ type: 'sine', f0: 140, f1: 48, t: 0.38, vol: 0.28 });
      for (let i = 0; i < 3; i++) {
        tone({ type: 'sawtooth', f0: 640, f1: 960, t: 0.18, vol: 0.08, delay: i * 0.3 });
        tone({ type: 'triangle', f0: 440, f1: 660, t: 0.14, vol: 0.1, delay: i * 0.3 + 0.14 });
      }
    },
    mikiBoom() {
      if (!ready('mikiBoom', 450)) return;
      // Massive two-stage whole-table bomb blast + bright win chord
      noise({ t: 1.15, vol: 0.48, f0: 2200, f1: 55 });
      noise({ t: 0.65, vol: 0.25, f0: 4200, f1: 400, type: 'bandpass', delay: 0.1 });
      tone({ type: 'sine', f0: 170, f1: 32, t: 0.9, vol: 0.48 });
      tone({ type: 'sawtooth', f0: 110, f1: 38, t: 0.6, vol: 0.2, delay: 0.08 });
      [523, 659, 784, 1047].forEach((f, i) => {
        tone({ type: 'triangle', f0: f, t: 0.42, vol: 0.14, delay: 0.35 + i * 0.07 });
      });
    },
    wave() {
      if (!ready('wave', 1500)) return;
      [392, 494, 587, 784].forEach((f, i) => tone({ type: 'triangle', f0: f, t: 0.2, vol: 0.14, delay: i * 0.12 }));
    },
    // Big wave wash: a long, slow water whoosh that rises, then falls away.
    wash() {
      if (!ready('wash', 4000)) return;
      noise({ t: 2.4, vol: 0.3, f0: 200, f1: 2400, q: 0.6 });
      noise({ t: 2.0, vol: 0.13, f0: 4800, f1: 800, q: 0.9, type: 'bandpass', delay: 0.2 });
      noise({ t: 1.6, vol: 0.16, f0: 800, f1: 180, delay: 1.8 });
      tone({ type: 'sine', f0: 180, f1: 48, t: 2.2, vol: 0.24 });
      [392, 523, 659].forEach((f, i) => tone({ type: 'triangle', f0: f, t: 0.4, vol: 0.08, delay: 2.1 + i * 0.14 }));
    },
    boom() {
      if (!ready('boom', 150)) return;
      noise({ t: 0.5, vol: 0.4, f0: 1400, f1: 70 });
      tone({ type: 'sine', f0: 150, f1: 40, t: 0.45, vol: 0.4 });
    },
    zap() {
      if (!ready('zap', 150)) return;
      for (let i = 0; i < 6; i++) {
        tone({ type: 'sawtooth', f0: 300 + Math.random() * 1600, f1: 200 + Math.random() * 900, t: 0.05, vol: 0.07, delay: i * 0.04 });
      }
      noise({ t: 0.25, vol: 0.1, f0: 6000, type: 'highpass' });
    },
    click() {
      if (!ready('click', 40)) return;
      tone({ type: 'square', f0: 1200, f1: 800, t: 0.04, vol: 0.06 });
    },
    error() {
      if (!ready('error', 400)) return;
      tone({ type: 'sawtooth', f0: 180, f1: 120, t: 0.2, vol: 0.1 });
    },
  };
  return api;
})();
