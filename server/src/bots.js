export const AUTO_BOT_LIMIT = 50;

/** Auto is the default so existing installations keep their current behaviour. */
export function isBotAuto(settings = {}) {
  return String(settings.botAuto ?? '1') !== '0';
}

/**
 * Auto mode spreads the admin baseline over a wider range so consecutive
 * rounds do not cluster around the same table size. It never exceeds 50.
 * Manual mode is exact: the entered number is used as-is with no 50-bot cap.
 */
export function botSeatTarget(settings = {}, random = Math.random) {
  const parsed = Math.floor(Number(settings?.botCount));
  const requested = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  if (!isBotAuto(settings)) return requested;

  const baseline = Math.min(AUTO_BOT_LIMIT, requested);
  if (baseline <= 0) return 0;
  const min = Math.max(4, baseline - 7);
  const max = Math.max(min, Math.min(AUTO_BOT_LIMIT, baseline + 14));
  return min + Math.floor(random() * (max - min + 1));
}

/**
 * Spreads bot card purchases across the waiting window instead of seating the
 * whole table the instant the picker opens. The last purchase still lands a
 * little before the window closes so every planned bot can be locked in.
 */
export function botJoinDelays(count, windowMs, random = Math.random) {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  const window = Math.max(0, Number(windowMs) || 0);
  if (!total || !window) return [];

  const first = Math.min(3200, window * 0.12);
  const last = Math.max(first, window - Math.min(3500, window * 0.2));
  const span = Math.max(0, last - first);
  const step = span / total;
  return Array.from({ length: total }, (_, index) => {
    const jitter = (Math.max(0, Math.min(1, random())) - 0.5) * step * 0.7;
    return Math.max(0, first + step * (index + 0.5) + jitter);
  });
}

// Real Ethiopian male names: formal first names plus the short forms friends
// actually use. No "Lucky", "King" or "Boss" style handles.
const BOT_NAMES = [
  // Formal first names.
  'Abdi', 'Abdisa', 'Abebe', 'Abel', 'Abera', 'Abubeker', 'Abrham', 'Adane',
  'Addisu', 'Adem', 'Admasu', 'Adugna', 'Aklilu', 'Alemayehu', 'Alemu', 'Alemseged',
  'Amanuel', 'Amare', 'Araya', 'Assefa', 'Ayalew', 'Ayele', 'Bantie', 'Befekadu',
  'Bekele', 'Belay', 'Bereket', 'Beyene', 'Binyam', 'Biruk', 'Bisrat', 'Boru',
  'Chala', 'Daba', 'Dadi', 'Dagmawi', 'Dagne', 'Daniel', 'Dawit', 'Degefa',
  'Demeke', 'Dereje', 'Desalegn', 'Desta', 'Dugasa', 'Dinku', 'Diriba', 'Dula',
  'Ejigu', 'Elias', 'Endale', 'Ermias', 'Eshetu', 'Eyob', 'Fasil', 'Fekadu',
  'Feyisa', 'Fikru', 'Gadisa', 'Gashaw', 'Gebre', 'Gemechu', 'Getachew', 'Getu',
  'Girma', 'Girmay', 'Gizaw', 'Gudeta', 'Guta', 'Habtamu', 'Habte', 'Hagos',
  'Haile', 'Hailu', 'Hassen', 'Henok', 'Ibrahim', 'Jemal', 'Kassa', 'Kebede',
  'Kedir', 'Kefyalew', 'Kelemu', 'Kidane', 'Kiflom', 'Lema', 'Lemma', 'Lulseged',
  'Mamo', 'Mekbib', 'Mekonnen', 'Melaku', 'Meles', 'Mengistu', 'Mesfin', 'Mikael',
  'Misganaw', 'Mohammed', 'Molla', 'Mubarek', 'Mulugeta', 'Mustafa', 'Nahom',
  'Natnael', 'Nebiyu', 'Nega', 'Negasi', 'Negash', 'Negusse', 'Nigussie', 'Oumer',
  'Petros', 'Reda', 'Regassa', 'Robel', 'Samuel', 'Sebsibe', 'Shiferaw', 'Siraj',
  'Sisay', 'Solomon', 'Sultan', 'Tadesse', 'Tamiru', 'Tarekegn', 'Taye', 'Tekle',
  'Tesfaye', 'Teshome', 'Tessema', 'Tewodros', 'Tilahun', 'Tiruneh', 'Tomas',
  'Tsegaye', 'Wendimu', 'Wolde', 'Wondimu', 'Worku', 'Yared', 'Yasin', 'Yemane',
  'Yetbarek', 'Yilma', 'Yohannes', 'Yonas', 'Zeleke', 'Zerihun', 'Zewdu',
  // Short forms and nicknames.
  'Abi', 'Abu', 'Addu', 'Adu', 'Aki', 'Aman', 'Ashu', 'Beka',
  'Bini', 'Biru', 'Chali', 'Dagi', 'Dani', 'Dawi', 'Degu', 'Dima',
  'Eli', 'Endi', 'Eri', 'Eshu', 'Eyo', 'Fasi', 'Feku', 'Gada',
  'Gash', 'Gemi', 'Geta', 'Gima', 'Habi', 'Ibra', 'Jama', 'Jema',
  'Jirata', 'Joni', 'Kebe', 'Kedi', 'Kefa', 'Kele', 'Kifa', 'Meki',
  'Meku', 'Mesay', 'Miko', 'Mola', 'Mosi', 'Muba', 'Nati', 'Nebi',
  'Negi', 'Negu', 'Robi', 'Sami', 'Sebi', 'Sefa', 'Sira', 'Sisa',
  'Soli', 'Tadi', 'Tami', 'Tedi', 'Tefi', 'Tesi', 'Tila', 'Tiri',
  'Tola', 'Toma', 'Wale', 'Wodi', 'Yare', 'Yasi', 'Yema', 'Yeti',
  'Yila', 'Yoni', 'Zeki', 'Zeri', 'Zewi',
];

const BOT_EMOJIS = [
  '🔥', '⚡', '⭐', '💎', '👑', '🎲', '🚀', '🏆',
  '🦁', '🌟', '💫', '🍀', '🎉', '😎', '🎯', '💥',
  '✨', '🏅', '💠', '🔷', '🔶', '🌠', '🦅', '🐺',
  '🐯', '🦊', '🐉', '🌊', '🎧', '🎮', '⚽', '🏀',
  '💯', '🔱',
];

// Most display names stay plain; one in four gets a short emoji tail. Among
// those, about a third carry two or three different emojis, which is common in
// real chat-app names without looking like a bot label.
const EMOJI_CHANCE = 0.25;
const DOUBLE_EMOJI_CHANCE = 0.27;
const TRIPLE_EMOJI_CHANCE = 0.08;

function emojiSuffix(random) {
  const roll = random();
  const count =
    roll < TRIPLE_EMOJI_CHANCE
      ? 3
      : roll < TRIPLE_EMOJI_CHANCE + DOUBLE_EMOJI_CHANCE
        ? 2
        : 1;
  const pool = [...BOT_EMOJIS];
  const picked = [];
  for (let index = 0; index < count; index += 1) {
    const pick = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
    picked.push(pool[pick]);
    pool.splice(pick, 1);
  }
  return picked.join('');
}

/**
 * Picks an unused Ethiopian male name, using either a formal first name or a
 * natural short form. About a quarter of names get a one-to-three emoji tail,
 * mimicking real chat-app display names. If a table ever exceeds the name
 * pool, it reuses a name instead of falling back to a numbered player label.
 */
export function randomBotName(used = new Set(), random = Math.random) {
  const available = BOT_NAMES.filter((first) => {
    if (used.has(first)) return false;
    for (const name of used) {
      if (String(name).startsWith(`${first} `)) return false;
    }
    return true;
  });
  const pool = available.length ? available : BOT_NAMES;
  const index = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
  const first = pool[index];
  let name = first;
  if (random() < EMOJI_CHANCE) {
    name = `${first} ${emojiSuffix(random)}`;
  }
  used.add(name);
  return name;
}
