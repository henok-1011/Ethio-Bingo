import { prisma } from './db.js';

/**
 * Platform settings live in the database but are cached in memory for the
 * game loop (which reads them every tick). Update through updateSettings()
 * so the cache stays in sync.
 */
export const DEFAULT_SETTINGS = {
  stake: '2000', // 20 ETB entry fee
  registrationBonusEnabled: '1', // welcome bonus for newly created players
  registrationBonus: '5000', // 50 ETB, stored in santim
  depositBonusEnabled: '1', // play-only bonus on every verified deposit
  depositBonusPercent: '20', // percent of the deposit, e.g. 20 = 20%
  botCount: '8',
  botAuto: '1', // auto ranges up to botCount; manual uses botCount exactly
  waitSeconds: '30', // card selection window
  callIntervalMs: '3000',
  roundEndDelayMs: '8000',
  platformFeeRate: '0.2',
  autoStart: 'true',
  voiceEnabled: 'true',
  minWithdraw: '5000', // 50 ETB
  maxAutoVerify: '500000', // 5,000 ETB
  agentMinWithdraw: '5000', // 50 ETB
  agentCardCommission: '50', // 0.50 ETB per successful card purchase
  streakEnabled: '1', // daily streak wheel + tier ladder
  nextWinner: 'none', // JSON override applied to the next round
  announcementText: '', // latest in-app announcement shown to players
  announcementImage: '',
  announcementAt: '',
  receiptAllowed: '1', // players may verify Telebirr / CBE receipt links
  smsAllowed: '0', // legacy SMS deposit parsing, off by default
  alertChatIds: '', // comma-separated Telegram chat IDs that get admin alerts
  depositMaxAgeHours: '24', // receipts paid longer ago than this go to review
  depositPayerCheck: '1', // payer telebirr number must match the player's phone
  depositRequirePhone: '0', // 1 = players without a phone always go to review
};

let cache = { ...DEFAULT_SETTINGS };

export async function loadSettings() {
  const rows = await prisma.platformSetting.findMany();
  const merged = { ...DEFAULT_SETTINGS };
  for (const row of rows) merged[row.key] = row.value;
  cache = merged;
  return cache;
}

export function getSettings() {
  return cache;
}

export async function updateSettings(patch, staffId = null) {
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const entries = Object.entries(patch).filter(([key]) => allowed.includes(key));
  for (const [key, value] of entries) {
    const stringValue = String(value);
    await prisma.platformSetting.upsert({
      where: { key },
      update: { value: stringValue },
      create: { key, value: stringValue },
    });
    cache[key] = stringValue;
  }
  if (entries.length && staffId) {
    await prisma.adminAction.create({
      data: {
        staffId,
        actionType: 'settings_update',
        details: JSON.stringify(Object.fromEntries(entries)),
      },
    });
  }
  return cache;
}

export async function setSetting(key, value) {
  await prisma.platformSetting.upsert({
    where: { key },
    update: { value: String(value) },
    create: { key, value: String(value) },
  });
  cache[key] = String(value);
}
