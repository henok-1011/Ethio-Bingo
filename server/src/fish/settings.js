import { prisma } from '../db.js';
import { AppError } from '../util.js';

// Fish difficulty settings live in the shared PlatformSetting table so they
// need no extra table. 1 fish point = 1 ETB. RTP is the long-run win-back
// share of every bet; volatility controls how smooth or swingy results feel.
export const DEFAULT_FISH_SETTINGS = {
  rtp: 0.92,
  volatility: 1.0,
};

const KEYS = {
  rtp: 'fishRtp',
  volatility: 'fishVolatility',
};

let cache = { ...DEFAULT_FISH_SETTINGS };

export async function loadFishSettings() {
  const rows = await prisma.platformSetting.findMany({
    where: { key: { in: Object.values(KEYS) } },
  });
  const next = { ...DEFAULT_FISH_SETTINGS };
  for (const row of rows) {
    if (row.key === KEYS.rtp) {
      const v = Number(row.value);
      if (Number.isFinite(v)) next.rtp = v;
    } else if (row.key === KEYS.volatility) {
      const v = Number(row.value);
      if (Number.isFinite(v)) next.volatility = v;
    }
  }
  cache = next;
  return cache;
}

export function getFishSettings() {
  return cache;
}

export async function updateFishSettings(patch, staffId = null) {
  const next = { ...cache };
  const changed = {};

  if (patch.rtp !== undefined) {
    const rtp = Number(patch.rtp);
    if (!Number.isFinite(rtp) || rtp < 0.1 || rtp > 1.2) {
      throw new AppError('Win-back percentage must be between 10% and 120%.');
    }
    next.rtp = rtp;
    changed.rtp = rtp;
  }
  if (patch.volatility !== undefined) {
    const volatility = Number(patch.volatility);
    if (!Number.isFinite(volatility) || volatility < 0.5 || volatility > 3.0) {
      throw new AppError('Stability must be between 0.5x and 3.0x.');
    }
    next.volatility = volatility;
    changed.volatility = volatility;
  }
  if (!Object.keys(changed).length) throw new AppError('Send a win-back percentage or stability value.');

  for (const [name, value] of Object.entries(changed)) {
    await prisma.platformSetting.upsert({
      where: { key: KEYS[name] },
      update: { value: String(value) },
      create: { key: KEYS[name], value: String(value) },
    });
  }
  cache = next;

  if (staffId) {
    await prisma.adminAction.create({
      data: {
        staffId,
        actionType: 'fish_settings_update',
        details: JSON.stringify(changed),
      },
    });
  }
  return cache;
}
