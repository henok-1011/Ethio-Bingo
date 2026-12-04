// Short UI effects for the streak wheel. The files are local copies of the
// free Mixkit sound effects (wheel spin, coin win, tier-up swoosh) so playback
// is instant and works offline; nothing is streamed from a third party at
// runtime and no voice clips are used here.
const BASE = `${String(import.meta.env?.BASE_URL || '/').replace(/\/$/, '')}/sounds`;

const FILES = {
  spin: 'wheel-spin.mp3',
  win: 'reward-win.mp3',
  tier: 'tier-up.mp3',
};

const cache = new Map();
let activeAudio = null;
let activeStop = null;

function audioFor(name) {
  if (typeof Audio === 'undefined') return null;
  if (cache.has(name)) return cache.get(name);
  const file = FILES[name];
  if (!file) return null;
  const audio = new Audio(`${BASE}/${file}`);
  audio.preload = 'auto';
  cache.set(name, audio);
  return audio;
}

/** Plays one short effect, replacing whatever was playing. */
export function playSound(name, { volume = 0.45, maxMs = 0, enabled = true } = {}) {
  if (!enabled) return false;
  stopSound();
  const source = audioFor(name);
  if (!source) return false;

  const audio = source.cloneNode(true);
  audio.volume = Math.max(0, Math.min(1, volume));
  activeAudio = audio;
  const played = audio.play();
  if (played && typeof played.catch === 'function') played.catch(() => {});

  if (maxMs > 0) {
    activeStop = setTimeout(() => {
      try {
        audio.pause();
      } catch {
        /* ignore */
      }
      if (activeAudio === audio) activeAudio = null;
    }, maxMs);
  }
  return true;
}

export function stopSound() {
  if (activeStop) {
    clearTimeout(activeStop);
    activeStop = null;
  }
  if (!activeAudio) return;
  try {
    activeAudio.pause();
    activeAudio.currentTime = 0;
  } catch {
    /* ignore */
  }
  activeAudio = null;
}

/** Warms the files during idle time so the first spin is not silent. */
export function preloadStreakSounds() {
  for (const name of Object.keys(FILES)) {
    const audio = audioFor(name);
    if (audio) audio.load?.();
  }
}
