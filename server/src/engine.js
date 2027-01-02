import { prisma } from './db.js';
import { getSettings, setSetting } from './settings.js';
import { buildCardPool, cardHasBingo, cardsHaveBingo, completedPatterns, generateCard, shuffleDeck, winningCardFor } from './bingo.js';
import { emptyMarks, markCard, markCalledNumbers, unmarkCard } from './marking.js';
import { broadcast, broadcastState, broadcastTimers, emitToUser } from './realtime.js';
import { AppError } from './util.js';
import {
  creditCardPurchaseCommissions,
  markReferralActive,
  reverseCardPurchaseCommission,
  reverseCardPurchaseCommissionsForGame,
} from './agents.js';
import {
  computePayout,
  projectedPrizeStakes,
  settleRound,
  totalRealStakes,
} from './payouts.js';
import { botJoinDelays, botSeatTarget, isBotAuto, randomBotName } from './bots.js';
import {
  buildForcedScript,
  buildNaturalPlan,
  chooseForcedNumber,
  createForcedPlan,
} from './forced-draw.js';
import { cashStakePerCard, splitBonusRefund, splitBonusStake } from './registration-bonus.js';
import { recordStreakPlay } from './streak.js';

// Cards are numbered 1..432. Every number is a distinct card and a number
// can only be bought once per round.
export const MAX_CARDS = 432;

// The last seconds of the card-selection window are left untouched, so the deal
// is final before players can see their cards.
const WAITING_LOCK_MS = 5000;

const state = {
  current: null,
  timer: null,
  ticking: false,
  creating: false,
  joining: new Set(),
};

function randomPhone4() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function phone4From(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : randomPhone4();
}

function randomPhone() {
  return `+2519${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
}

/** Drops bots so every real card bought takes one seat at the table. */
function removeBotsForRealCards(round, count) {
  if (!round.seatTarget || count <= 0) return [];
  const bots = round.players.filter((p) => p.isBot && !p.forced);
  const currentBots = round.players.filter((p) => p.isBot).length;
  const room = Math.max(0, currentBots - round.botFloor);
  const removeCount = Math.min(count, room, bots.length);
  const removed = [];
  for (let i = 0; i < removeCount; i += 1) {
    const bot = bots.splice(Math.floor(Math.random() * bots.length), 1)[0];
    const index = round.players.indexOf(bot);
    if (index >= 0) round.players.splice(index, 1);
    for (const slot of bot.slots || []) {
      if (round.taken.get(slot) === bot.id) round.taken.delete(slot);
    }
    removed.push(bot.id);
  }
  if (removed.length) round.removedBotIds.push(...removed);
  return removed;
}

async function pruneBotsForRealCards(round) {
  // Manual mode keeps exactly the number the admin entered.
  if (!round.botAuto) return;
  const realCards = round.players
    .filter((p) => !p.isBot)
    .reduce((sum, p) => sum + (p.cards?.length || 0), 0);
  const removedBots = removeBotsForRealCards(round, realCards);
  if (!removedBots.length) return;
  await prisma.gamePlayer
    .deleteMany({ where: { id: { in: removedBots } } })
    .catch((err) => console.error('[engine] bot cleanup failed:', err.message));
  await prisma.game
    .update({ where: { id: round.id }, data: { botCount: round.players.filter((p) => p.isBot).length } })
    .catch(() => {});
}

/** Public winner phone format: +251*****9780 (only the last four digits are visible). */
export function maskPhone(value) {
  return `+251*****${phone4From(value)}`;
}

function ensureMarks(player) {
  if (!Array.isArray(player.marks)) player.marks = emptyMarks(player.cards || []);
  while (player.marks.length < (player.cards?.length || 0)) player.marks.push(new Set());
  return player.marks;
}

function winnerCardFor(player) {
  const cards = player.cards || [];
  const slots = player.slots || [];
  const marks = ensureMarks(player);
  // Show the card that actually completed the winning patterns, not the first
  // card that happens to have one completed row.
  const winning = winningCardFor(cards, marks);
  if (winning) {
    return {
      card: cards[winning.index],
      line: winning.line,
      marked: [...marks[winning.index]].sort((a, b) => a - b),
      cardNumber: slots[winning.index] || winning.index + 1,
    };
  }
  return cards.length
    ? {
        card: cards[0],
        line: null,
        marked: [...(marks[0] || [])].sort((a, b) => a - b),
        cardNumber: slots[0] || 1,
      }
    : null;
}

function cardForSlot(round, slot) {
  // All seats share one pre-built pool, so every column in the round is unique.
  return round.cardPool?.[slot - 1] || generateCard((round.seed + slot * 7919) >>> 0);
}

async function seatPlannedBot(round, plan) {
  if (!plan || plan.seated) return null;
  const freeSlots = [];
  for (let slot = 1; slot <= MAX_CARDS; slot += 1) {
    if (!round.taken.has(slot)) freeSlots.push(slot);
  }
  if (!freeSlots.length) return null;

  const slot = freeSlots[Math.floor(Math.random() * freeSlots.length)];
  const cards = [
    plan.forced && round.forcedScript
      ? round.forcedScript.card
      : cardForSlot(round, slot),
  ];
  // Reserve the number before the database write. Otherwise a player could
  // buy the same card number during the await and both would hold it.
  const pending = `bot-pending:${plan.name}`;
  round.taken.set(slot, pending);
  let row;
  try {
    row = await prisma.gamePlayer.create({
      data: {
        gameId: round.id,
        isBot: true,
        botName: plan.name,
        cards: JSON.stringify(cards),
        paidStake: 0,
      },
    });
  } catch (err) {
    if (round.taken.get(slot) === pending) round.taken.delete(slot);
    throw err;
  }

  plan.seated = true;
  round.taken.set(slot, row.id);
  const player = {
    id: row.id,
    userId: null,
    isBot: true,
    name: plan.name,
    phone: randomPhone(),
    phone4: randomPhone4(),
    cards,
    slots: [slot],
    marks: emptyMarks(cards),
    autoMark: true,
    paidStake: 0,
    claimAt: 0,
    claimed: false,
    forced: plan.forced,
  };
  round.players.push(player);
  return player;
}

async function seatPendingBots(round, now = Date.now(), all = false) {
  if (!round?.botPlan?.length) return 0;
  let seated = 0;
  for (const plan of round.botPlan) {
    if (plan.seated || (!all && plan.joinAt > now)) continue;
    try {
      const bot = await seatPlannedBot(round, plan);
      if (bot) seated += 1;
    } catch (err) {
      console.error('[engine] bot seat failed:', err.message);
    }
  }
  if (seated) {
    round.prizePool = prizePoolFor(round);
    await prisma.game
      .update({ where: { id: round.id }, data: { prizePool: round.prizePool } })
      .catch((err) => console.error('[engine] bot pot update failed:', err.message));
  }
  return seated;
}

async function seatAllPlannedBots(round) {
  return seatPendingBots(round, Number.MAX_SAFE_INTEGER, true);
}

function prizePoolFor(round) {
  return computePayout({
    stakes: projectedPrizeStakes({
      players: round.players,
      stake: round.stake,
      botAuto: round.botAuto,
      botFloor: round.botFloor,
    }),
    platformFeeRate: getSettings().platformFeeRate,
    realWinnerCount: 0,
  }).pool;
}

function playerHasBingo(player) {
  return cardsHaveBingo(player.cards, ensureMarks(player));
}

/** True once any single line (row, diagonal or the four corners) is complete. */
function playerHasAnyPattern(player, called) {
  return (player.cards || []).some(
    (card) => completedPatterns(card, called).length > 0,
  );
}

function forcedPlayerFor(round) {
  if (!round?.forcedWinner) return null;
  return (
    round.players.find((player) =>
      round.forcedWinner.type === 'user'
        ? player.userId === round.forcedWinner.userId
        : player.isBot && player.forced,
    ) || null
  );
}

function timerFields(round, now = Date.now()) {
  return {
    id: round.id,
    nextCallInMs: round.status === 'CALLING' ? Math.max(0, round.nextCallAt - now) : null,
    startsInMs: round.status === 'WAITING' && Number(getSettings().autoStart) !== 0
      ? Math.max(0, round.waitEndsAt - now)
      : null,
    selectionEndsInMs: round.status === 'WAITING' ? Math.max(0, round.waitEndsAt - now) : null,
    nextRoundInMs: round.status === 'ENDED' ? Math.max(0, round.nextRoundAt - now) : null,
  };
}

export function getPublicState() {
  const round = state.current;
  if (!round) {
    return {
      status: 'IDLE',
      playersCount: 0,
      cardsCount: 0,
      playerCount: 0,
      players: [],
      calledNumbers: [],
      prizePool: 0,
      offeredPrizePool: 0,
      stake: 0,
    };
  }
  const now = Date.now();
  const cards = [];
  for (const player of round.players) {
    const slots = player.slots || [];
    (player.cards || []).forEach((_card, index) => {
      cards.push({
        playerId: player.id,
        name: player.name,
        cardNumber: slots[index] || index + 1,
      });
    });
  }
  cards.sort((a, b) => a.cardNumber - b.cardNumber);
  return {
    id: round.id,
    status: round.status,
    stake: round.stake,
    prizePool: round.prizePool,
    // The pot advertised during the round. It can differ from prizePool after
    // a bot wins, because no real winner is paid and the payout pool is zero.
    offeredPrizePool: round.offeredPrizePool ?? round.prizePool,
    // `playersCount` historically meant cards and is kept for older clients.
    // Use `playerCount` for people and `cardsCount` for card seats.
    playersCount: cards.length,
    cardsCount: cards.length,
    playerCount: round.players.length,
    players: cards,
    calledNumbers: [...round.called],
    lastCalled: round.lastCalled,
    takenCards: [...round.taken.keys()],
    ...timerFields(round, now),
    roundEndDelayMs: Number(getSettings().roundEndDelayMs),
    winners: round.winners || [],
    drawNumber: round.called.size,
  };
}

export function getPlayerView(round, userId) {
  if (!round) return null;
  const player = round.players.find((p) => p.userId === userId);
  if (!player) return null;
  const payout = (round.payouts || {})[player.id] || 0;
  const marks = ensureMarks(player);
  return {
    playerId: player.id,
    cards: player.cards,
    slots: player.slots || [],
    autoMark: player.autoMark !== false,
    marked: marks.map((set) => [...set].sort((a, b) => a - b)),
    spent: player.paidStake || 0,
    hasBingo: playerHasBingo(player),
    isWinner: Boolean(round.winnerIds?.includes(player.id)),
    winAmount: payout,
    roundId: round.id,
  };
}

export function getStateForUser(userId) {
  return { ...getPublicState(), you: getPlayerView(state.current, userId) };
}

function roundSignature(round) {
  if (!round) return 'idle';
  return [
    round.id,
    round.status,
    round.called.size,
    round.lastCalled ?? '',
    round.taken.size,
    round.players.length,
    round.winnerIds?.length ?? 0,
    round.winners?.length ?? 0,
    round.nextCallAt,
    round.waitEndsAt,
    round.nextRoundAt,
  ].join('|');
}

let lastSignature = '';

function broadcastAll() {
  const round = state.current;
  lastSignature = roundSignature(round);
  const pub = getPublicState();
  broadcastState(pub);
  if (!round) return;
  for (const player of round.players) {
    if (player.userId) {
      emitToUser(player.userId, 'you', getPlayerView(round, player.userId));
    }
  }
}

/**
 * The goal changes only a few times per round, but the countdown changes every
 * second. Send the full state (several KB to every player) only on a real
 * change, and the small timer object otherwise.
 */
function broadcastTick() {
  const round = state.current;
  if (!round) return;
  if (roundSignature(round) !== lastSignature) {
    broadcastAll();
    return;
  }
  broadcastTimers(timerFields(round));
}

async function refundStaleRounds() {
  const stale = await prisma.game.findMany({
    where: { status: { in: ['WAITING', 'CALLING'] } },
    include: { players: true },
  });
  for (const game of stale) {
    for (const p of game.players) {
      if (!p.isBot && p.userId && p.paidStake > 0) {
        const refund = splitBonusRefund(p.paidStake, p.bonusStake);
        await prisma.$transaction([
          prisma.user.update({
            where: { id: p.userId },
            data: {
              balance: { increment: refund.cashRefund },
              bonusBalance: { increment: refund.bonusRefund },
            },
          }),
          prisma.transaction.create({
            data: {
              userId: p.userId,
              type: 'refund',
              amount: p.paidStake,
              status: 'completed',
              reference: `game:${game.id}`,
              meta: `Round interrupted by server restart; bonus:${refund.bonusRefund} cash:${refund.cashRefund}`,
            },
          }),
        ]);
        emitToUser(p.userId, 'balance', { refreshed: true });
        await reverseCardPurchaseCommissionsForGame(game.id, p.userId).catch((err) =>
          console.error('[engine] commission reversal failed:', err.message),
        );
      }
    }
    await prisma.game.update({
      where: { id: game.id },
      data: { status: 'ENDED', endedAt: new Date(), platformFee: 0, prizePool: 0 },
    });
  }
}

async function resolveNextWinner() {
  const raw = getSettings().nextWinner;
  if (!raw || raw === 'none') return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed.type === 'user' && parsed.userId) {
    const user = await prisma.user.findUnique({ where: { id: Number(parsed.userId) } });
    if (user && !user.isBanned) {
      return { type: 'user', userId: user.id, name: user.firstName || user.username || `User ${user.id}` };
    }
  }
  if (parsed.type === 'bot') {
    // A bot override is a standing selection: every new round reads it again
    // and assigns a fresh Ethiopian name and a random card number. Old queued
    // names are ignored.
    return { type: 'bot' };
  }
  return null;
}

async function createRound() {
  if (state.creating || state.current) return;
  state.creating = true;
  try {
    const settings = getSettings();
    const stake = Math.max(100, Number(settings.stake));
    const forced = await resolveNextWinner();
    const botAuto = isBotAuto(settings);
    const botCount = Math.max(botSeatTarget(settings), forced?.type === 'bot' ? 1 : 0);
    const waitMs = Math.max(5, Number(settings.waitSeconds)) * 1000;
    const roundStartedAt = Date.now();

    const game = await prisma.game.create({
      data: {
        stake,
        botCount,
        status: 'WAITING',
        forcedWinnerType: forced?.type || null,
        forcedWinnerId: forced?.type === 'user' ? forced.userId : null,
      },
    });
    const seed = game.id * 2654435761;
    let forcedScript = null;
    if (forced) {
      // A forced round is scripted while the table is still empty. Every card
      // shares the same 50-number call set, so no opponent can ever complete a
      // line and the winner can finish at a normal call count.
      for (let attempt = 0; attempt < 4 && !forcedScript; attempt += 1) {
        try {
          forcedScript = buildForcedScript({
            seed: (seed + attempt * 2654435761) >>> 0,
            slots: MAX_CARDS,
          });
        } catch (err) {
          console.error('[engine] forced script failed:', err.message);
        }
      }
      if (!forcedScript) {
        console.error('[engine] no natural forced script; using the fast fallback');
      }
    }

    const round = {
      id: game.id,
      status: 'WAITING',
      stake,
      seatTarget: botCount,
      botAuto,
      botFloor: botAuto && botCount > 2 ? Math.max(1, Math.round(botCount * 0.15)) : 0,
      removedBotIds: [],
      seed,
      cardPool: forcedScript ? forcedScript.pool : buildCardPool(seed),
      botPlan: [],
      players: [],
      called: new Set(),
      lastCalled: null,
      deck: shuffleDeck(),
      taken: new Map(),
      waitEndsAt: roundStartedAt + waitMs,
      nextCallAt: 0,
      nextRoundAt: 0,
      prizePool: 0,
      offeredPrizePool: null,
      winners: [],
      winnerIds: [],
      payouts: {},
      forcedWinner: forced,
      forcedScript,
      forcedWinAt: 0,
      forcedPlan: null,
      humanBingoAt: 0,
    };

    const used = new Set();
    const joinDelays = botJoinDelays(botCount, waitMs);
    for (let i = 0; i < botCount; i += 1) {
      const isForcedBot = forced?.type === 'bot' && i === 0;
      const name = randomBotName(used);
      if (isForcedBot) forced.name = name;
      round.botPlan.push({
        name,
        forced: isForcedBot,
        joinAt: roundStartedAt + (joinDelays[i] || 0),
        seated: false,
      });
    }
    round.botPlan.sort((a, b) => a.joinAt - b.joinAt);

    // Bots buy their cards during the selection window. The pot grows as each
    // one joins, just like real players picking card numbers.
    round.prizePool = prizePoolFor(round);
    state.current = round;
    await prisma.game.update({
      where: { id: game.id },
      data: { status: 'WAITING', prizePool: round.prizePool },
    });
    // A bot override repeats every round until the admin changes it. A player
    // override is consumed by the one round it was queued for.
    if (forced && forced.type !== 'bot') await setSetting('nextWinner', 'none');
    await prisma.adminAction.create({
      data: {
        actionType: 'round_create',
        details: `game:${game.id} stake:${stake} bots:${botCount}${forced ? ` forced:${forced.type}:${forced.userId || forced.name}` : ''}`,
      },
    });
    broadcastAll();
    return round;
  } finally {
    state.creating = false;
  }
}

/**
 * Re-scripts a waiting round for a new winner.
 *
 * Players only see slot numbers during the selection window, never the cards
 * themselves, so every seat can be dealt again from a fresh forced pool. The
 * chosen player keeps their slot numbers and one of their cards becomes the
 * winner card; everyone else is rebuilt from the same line-free pool.
 *
 * Returns false when the script cannot be built or a bot seat is unavailable;
 * the caller then falls back to attaching the winner to the existing deal.
 */
async function rescriptWaitingRound(round, override) {
  let script = null;
  for (let attempt = 0; attempt < 4 && !script; attempt += 1) {
    try {
      script = buildForcedScript({
        seed: (round.seed + attempt * 2654435761) >>> 0,
        slots: MAX_CARDS,
      });
    } catch (err) {
      console.error('[engine] waiting-window script failed:', err.message);
    }
  }
  if (!script) return false;

  let forcedPlayer = null;
  if (override.type === 'user') {
    round.forcedWinner = { ...override };
    forcedPlayer = round.players.find((p) => p.userId === override.userId) || null;
  } else if (override.type === 'bot') {
    let bot =
      round.players.find((p) => p.isBot && !p.forced) ||
      round.players.find((p) => p.isBot);
    if (!bot) {
      const plan = round.botPlan?.find((entry) => !entry.seated);
      if (!plan) return false;
      // The bot is seated after this point, so the winner card must be ready.
      plan.forced = true;
      round.forcedScript = script;
      try {
        bot = await seatPlannedBot(round, plan);
      } catch (err) {
        console.error('[engine] forced bot seat failed:', err.message);
        plan.forced = false;
        round.forcedScript = null;
        return false;
      }
      if (!bot) {
        plan.forced = false;
        round.forcedScript = null;
        return false;
      }
    }
    bot.forced = true;
    forcedPlayer = bot;
    round.forcedWinner = { type: 'bot', name: bot.name };
  } else {
    return false;
  }

  round.forcedScript = script;
  round.cardPool = script.pool;

  // Every seat keeps its chosen slot numbers but is dealt again from the new
  // pool. The winner's first card becomes the scripted card.
  const writes = [];
  for (const player of round.players) {
    const slots = player.slots || [];
    if (!slots.length) continue;
    const cards = slots.map((slot, index) =>
      player === forcedPlayer && index === 0 ? script.card : cardForSlot(round, slot),
    );
    player.cards = cards;
    player.marks = emptyMarks(cards);
    if (player.id) {
      writes.push(
        prisma.gamePlayer
          .update({ where: { id: player.id }, data: { cards: JSON.stringify(cards) } })
          .catch(() => {}),
      );
    }
  }
  await Promise.all(writes);

  round.forcedPlan = null;
  round.forcedWinAt = 0;
  round.forcedBingoAt = 0;
  round.humanBingoAt = 0;
  return true;
}

/**
 * Setting to store after an override is applied. A bot selection is standing,
 * so it stays queued. A player selection is one-time: once it reaches a round
 * the queue clears, which also cancels any standing bot selection.
 */
export function queuedWinnerSetting(override, appliedTo) {
  if (override.type === 'bot') return JSON.stringify({ type: 'bot' });
  return appliedTo ? 'none' : JSON.stringify(override);
}

/**
 * Applies a winner override to the round that is currently accepting it.
 * A waiting round accepts any player (they can still buy a card); a calling
 * round only accepts a player who already holds a card. A bot override uses
 * an existing bot seat so it never adds a fake player mid-round.
 */
export async function applyWinnerToCurrentRound(override) {
  const round = state.current;
  if (!round || round.status === 'ENDED') return null;
  // A waiting round was already scripted for one winner. Handing the prepared
  // card to a different player would change visible cards, so queue the new
  // override for the next round instead.
  if (round.status === 'WAITING' && round.forcedScript) return null;

  // During card selection the cards are hidden, so the table can be re-scripted
  // for a natural-length forced round. The final seconds stay a pure allocation
  // window: no changes are accepted once only WAITING_LOCK_MS remains.
  if (round.status === 'WAITING') {
    if (round.waitEndsAt - Date.now() <= WAITING_LOCK_MS) return null;
    if (await rescriptWaitingRound(round, override)) {
      if (override.type !== 'bot') await setSetting('nextWinner', 'none');
      await prisma.game
        .update({
          where: { id: round.id },
          data: {
            forcedWinnerType: round.forcedWinner.type,
            forcedWinnerId:
              round.forcedWinner.type === 'user' ? round.forcedWinner.userId : null,
          },
        })
        .catch(() => {});
      broadcastAll();
      return 'waiting';
    }
  }

  for (const player of round.players) player.forced = false;
  round.forcedWinner = null;
  round.forcedWinAt = 0;
  round.forcedPlan = null;
  round.forcedBingoAt = 0;
  round.humanBingoAt = 0;

  // A mid-round override can only guarantee its winner if nobody else already
  // shows a completed pattern. Returning null queues the override for the next
  // round instead of starting a draw that cannot erase a line players already
  // see on their cards.
  if (
    round.status === 'CALLING' &&
    round.players.some(
      (player) =>
        !player.isBot &&
        (override.type !== 'user' || player.userId !== override.userId) &&
        playerHasAnyPattern(player, round.called),
    )
  ) {
    return null;
  }

  if (override.type === 'user') {
    if (round.status === 'CALLING' && !round.players.some((p) => p.userId === override.userId)) {
      return null;
    }
    round.forcedWinner = { ...override };
  } else if (override.type === 'bot') {
    let bot = round.players.find((p) => p.isBot && !p.forced) || round.players.find((p) => p.isBot);
    if (!bot) {
      const plan = round.botPlan?.find((entry) => !entry.seated);
      if (plan) bot = await seatPlannedBot(round, plan);
    }
    if (!bot) return null;
    bot.forced = true;
    // Keep the bot's existing Ethiopian name; admin-supplied names are ignored.
    round.forcedWinner = { type: 'bot', name: bot.name };
  } else {
    return null;
  }

  round.forcedWinAt = 0;
  round.forcedPlan = null;
  round.humanBingoAt = 0;
  // A running round needs a finish that is already safe for every real
  // opponent. When that is impossible, keep the override queued instead of
  // risking somebody else's bingo.
  if (round.status === 'CALLING') {
    const forcedPlayer = forcedPlayerFor(round);
    round.forcedPlan = forcedPlayer
      ? createForcedPlan({
          called: round.called,
          players: round.players,
          forcedPlayer,
          deck: round.deck,
        })
      : null;
    if (!round.forcedPlan) {
      for (const player of round.players) player.forced = false;
      round.forcedWinner = null;
      round.forcedWinAt = 0;
      return null;
    }
    round.forcedWinAt = round.called.size + round.forcedPlan.sequence.length;
  }
  if (override.type !== 'bot') await setSetting('nextWinner', 'none');
  await prisma.game
    .update({
      where: { id: round.id },
      data: {
        forcedWinnerType: round.forcedWinner.type,
        forcedWinnerId: round.forcedWinner.type === 'user' ? round.forcedWinner.userId : null,
      },
    })
    .catch(() => {});
  broadcastAll();
  return round.status === 'WAITING' ? 'waiting' : 'calling';
}

/** Clears a queued override and any override already attached to the live round. */
export async function clearWinnerOverride() {
  await setSetting('nextWinner', 'none');
  const round = state.current;
  if (!round || round.status === 'ENDED') return;
  round.forcedWinner = null;
  round.forcedWinAt = 0;
  round.forcedPlan = null;
  round.forcedBingoAt = 0;
  round.humanBingoAt = 0;
  for (const player of round.players) player.forced = false;
  await prisma.game
    .update({ where: { id: round.id }, data: { forcedWinnerType: null, forcedWinnerId: null } })
    .catch(() => {});
  broadcastAll();
}

/**
 * Re-deals every seat from the round's forced pool once the table is locked.
 *
 * A waiting-window re-script can overlap a card purchase that already read the
 * old pool, so this repairs any stale card before the first call. The forced
 * player's first card is always the scripted winner card.
 */
async function redealFromScript(round) {
  const script = round.forcedScript;
  const forcedWinner = round.forcedWinner;
  const forcedPlayer = round.players.find((player) =>
    forcedWinner.type === 'user'
      ? player.userId === forcedWinner.userId
      : player.isBot && player.forced,
  );
  const writes = [];
  for (const player of round.players) {
    const slots = player.slots || [];
    if (!slots.length) continue;
    const cards = slots.map((slot, index) =>
      player === forcedPlayer && index === 0 ? script.card : cardForSlot(round, slot),
    );
    if (JSON.stringify(cards) === JSON.stringify(player.cards || [])) continue;
    player.cards = cards;
    player.marks = emptyMarks(cards);
    if (player.id) {
      writes.push(
        prisma.gamePlayer
          .update({ where: { id: player.id }, data: { cards: JSON.stringify(cards) } })
          .catch(() => {}),
      );
    }
  }
  await Promise.all(writes);
}

async function startCalling() {
  const round = state.current;
  if (!round || round.status !== 'WAITING') return;
  // Lock the table first so no more card changes can race the kickoff.
  round.status = 'CALLING';
  round.nextCallAt = Date.now();
  // New picks/deselects are now refused. Let any already in flight finish so
  // the pot and table below include them and nobody changes cards mid-round.
  for (let waited = 0; state.joining.size && waited < 5000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Anyone who has not bought yet gets their card before the first call so a
  // manually started round still has the configured table.
  await seatAllPlannedBots(round);
  await pruneBotsForRealCards(round).catch((err) =>
    console.error('[engine] bot cleanup failed:', err.message),
  );

  // Repair any card dealt from the old pool while a waiting-window re-script
  // was running, then build the long forced sequence. If the chosen player
  // never joined, drop the override and let the ordinary deck decide.
  if (round.forcedScript && round.forcedWinner) await redealFromScript(round);
  const forcedPlayer = forcedPlayerFor(round);
  if (round.forcedScript && round.forcedWinner) {
    if (!forcedPlayer) {
      round.forcedWinner = null;
      round.forcedWinAt = 0;
      round.forcedPlan = null;
    } else {
      const cardCount = round.players.reduce(
        (sum, player) => sum + (player.cards?.length || 0),
        0,
      );
      round.forcedPlan = buildNaturalPlan({
        script: round.forcedScript,
        players: round.players,
        forcedPlayer,
        cardCount,
      });
      if (round.forcedPlan) {
        round.forcedWinAt =
          round.called.size + round.forcedPlan.sequence.length;
      } else {
        console.error(
          '[engine] natural forced plan unavailable; playing the round normally',
        );
        round.forcedWinner = null;
        round.forcedWinAt = 0;
        for (const player of round.players) player.forced = false;
      }
    }
  }

  await Promise.all(
    round.players
      .filter((p) => !p.isBot && p.userId && p.paidStake > 0)
      .map((p) =>
        markReferralActive(p.userId).catch((err) =>
          console.error('[engine] referral activation failed:', err.message),
        ),
      ),
  );
  // Auto mode may have dropped bots while locking the table. Recompute so the
  // pot shown to players matches the seats that are actually playing.
  round.prizePool = prizePoolFor(round);
  round.offeredPrizePool = round.prizePool;
  await prisma.game.update({
    where: { id: round.id },
    data: { status: 'CALLING', startedAt: new Date(), prizePool: round.prizePool },
  });
  broadcast('game:started', { roundId: round.id });
  broadcastAll();
}

async function callNextNumber() {
  const round = state.current;
  if (!round || round.status !== 'CALLING') return;

  const interval = Math.max(1000, Number(getSettings().callIntervalMs));
  const forcedPlayer = forcedPlayerFor(round);

  // Once the forced card holds its two patterns, stop drawing: the round is
  // only waiting for the claim (or its grace). Extra calls during that wait
  // used to be able to hand a real opponent a second completed line.
  if (forcedPlayer && cardHasBingo(forcedPlayer.cards, round.called)) {
    round.nextCallAt = Date.now() + interval;
    return;
  }

  // A forced winner gets one precomputed sequence for the whole round. It is
  // validated call by call against every real opponent, so no filler can
  // combine with a later one to complete somebody else's winning pattern.
  if (forcedPlayer && round.forcedWinner && !round.forcedPlan) {
    if (round.forcedScript) {
      // The long plan is built when the table locks. Never replace it with the
      // fast finish, which ends an override within ten calls.
      round.nextCallAt = Date.now() + interval;
      return;
    }
    round.forcedPlan = createForcedPlan({
      called: round.called,
      players: round.players,
      forcedPlayer,
      deck: round.deck,
    });
    if (round.forcedPlan) {
      round.forcedWinAt = round.called.size + round.forcedPlan.sequence.length;
    } else {
      // No safe sequence yet: retry next interval instead of drawing blind.
      round.nextCallAt = Date.now() + interval;
      return;
    }
  }

  let number = chooseForcedNumber({
    deck: round.deck,
    called: round.called,
    forcedPlayer,
    plan: round.forcedPlan,
  });
  if (number != null) {
    const index = round.deck.indexOf(number);
    if (index >= 0) round.deck.splice(index, 1);
    else number = null;
  }
  if (number == null && forcedPlayer && round.forcedWinner) {
    // The planned sequence is finished or no longer playable. Hold the draw so
    // an unplanned number can never complete an opponent's winning pattern.
    round.nextCallAt = Date.now() + interval;
    return;
  }
  if (number == null) number = round.deck.pop();
  if (!number) {
    await finishRound(null);
    return;
  }
  round.called.add(number);
  round.lastCalled = number;
  for (const player of round.players) {
    if (player.autoMark) markCalledNumbers(player.cards, ensureMarks(player), [number]);
  }
  round.nextCallAt = Date.now() + Math.max(1000, Number(getSettings().callIntervalMs));
  await prisma.calledNumber.create({ data: { gameId: round.id, number } }).catch(() => {});
  broadcast('number', { number, roundId: round.id });
}

function scheduleBotClaims() {
  const round = state.current;
  if (!round || round.status !== 'CALLING') return;
  const now = Date.now();
  if (round.forcedWinner?.type === 'user') {
    const forced = forcedPlayerFor(round);
    if (forced) {
      // Hold bots for the forced human winner. If they have bingo but do not
      // press the button, claim for them after a short grace so the round
      // does not keep calling numbers indefinitely.
      if (cardHasBingo(forced.cards, round.called)) {
        if (!round.forcedBingoAt) round.forcedBingoAt = now;
        if (now - round.forcedBingoAt >= 10000) {
          markCalledNumbers(forced.cards, ensureMarks(forced), round.called);
          finishRound(forced).catch((err) =>
            console.error('[engine] forced settlement failed:', err.message),
          );
        }
      }
      return;
    }
    // The forced player never joined: let the round play out normally.
    round.forcedWinner = null;
    round.forcedWinAt = 0;
    round.forcedPlan = null;
  }
  const forcedBot = round.forcedWinner?.type === 'bot' ? forcedPlayerFor(round) : null;

  // Judge real players on the called numbers, not their marks: an Auto
  // Marking OFF player still has to tap the last number before pressing BINGO,
  // and a bot must not win during those seconds.
  const humanBingo = round.players.some((p) => !p.isBot && cardHasBingo(p.cards, round.called));
  if (humanBingo) {
    if (!round.humanBingoAt) round.humanBingoAt = now;
    // A real player who has completed bingo gets the first chance to press
    // the button. Without this, a bot whose claim timer happened to be due
    // could end the round in the same tick and the button would do nothing.
    if (now - round.humanBingoAt < 8000) return;
  } else {
    round.humanBingoAt = 0;
  }

  for (const player of round.players) {
    if (!player.isBot || player.claimed) continue;
    // In a forced-bot round only the chosen bot may claim.
    if (forcedBot && player !== forcedBot) continue;
    if (!playerHasBingo(player)) continue;
    if (!player.claimAt) {
      player.claimAt = now + 2800 + Math.random() * 2800;
    } else if (now >= player.claimAt) {
      player.claimed = true;
      finishRound(player).catch((err) =>
        console.error('[engine] bot settlement failed:', err.message),
      );
      return;
    }
  }
}

async function finishRound(triggerPlayer) {
  const round = state.current;
  if (!round || round.status !== 'CALLING') return;
  const previous = {
    status: round.status,
    winners: round.winners,
    winnerIds: round.winnerIds,
    payouts: round.payouts,
    prizePool: round.prizePool,
    offeredPrizePool: round.offeredPrizePool,
    nextRoundAt: round.nextRoundAt,
  };
  round.status = 'ENDED';
  const settings = getSettings();

  // Whoever ended the round with a valid claim wins it, alone. A forced
  // winner override never takes the win from a player who claimed first.
  // Only a round with no claimant (deck exhausted) falls back to the forced
  // player or to everyone holding bingo.
  let winners = [];
  if (triggerPlayer) {
    winners = [triggerPlayer];
  } else {
    const forced = forcedPlayerFor(round);
    winners = forced ? [forced] : round.players.filter((p) => playerHasBingo(p));
  }

  const realWinners = winners.filter((p) => !p.isBot);
  const realStakes = totalRealStakes(round.players);
  const offeredPool = Math.max(
    0,
    Math.floor(Number(round.offeredPrizePool ?? round.prizePool) || 0),
  );
  // The pot advertised at kickoff is the payout commitment. It includes bot
  // seats; any part they funded is a platform top-up, recorded as a negative
  // platform fee. Only real winners are credited.
  const { pool, platformFee, shares } = settleRound({
    cashStakes: realStakes,
    prizePool: offeredPool,
    realWinnerCount: realWinners.length,
  });
  // This map is the single source of truth for the amount shown on the
  // winner card, stored on the player row, credited to the wallet, and
  // written to the transaction history.
  const winnerPayouts = new Map(realWinners.map((p, index) => [p.id, shares[index] || 0]));

  // Bots never own money: a bot winner gets no wallet credit or transaction. A
  // real winner is shown exactly the share of the advertised pot credited to them.
  // If a real player won, show only the real winner(s) so a bot is never
  // exposed as a co-winner; a bot-only win keeps the advertised pot on its
  // result card as a cosmetic figure.
  const visibleWinners = realWinners.length ? realWinners : winners;
  round.winners = visibleWinners.map((p) => {
    const winning = winnerCardFor(p);
    return {
      name: p.name,
      phone4: phone4From(p.phone),
      phoneMasked: maskPhone(p.phone),
      amount: realWinners.length
        ? winnerPayouts.get(p.id) || 0
        : visibleWinners.length
          ? Math.floor(offeredPool / visibleWinners.length)
          : 0,
      cardNumber: winning?.cardNumber || 1,
      card: winning?.card || null,
      line: winning?.line || null,
      marked: winning?.marked || [],
    };
  });
  round.winnerIds = visibleWinners.map((p) => p.id);
  round.payouts = Object.fromEntries(winnerPayouts);
  round.offeredPrizePool = offeredPool;
  round.prizePool = pool;
  round.nextRoundAt = Date.now() + Math.max(2000, Number(settings.roundEndDelayMs));

  try {
    await prisma.$transaction(async (tx) => {
      await tx.game.update({
        where: { id: round.id },
        data: {
          status: 'ENDED',
          endedAt: new Date(),
          prizePool: pool,
          platformFee,
          winnerId: realWinners[0]?.userId || null,
        },
      });

      // A constant number of queries regardless of table size. One update per
      // seat used to push big rounds past the transaction timeout, which rolled
      // the claim back and let someone else win later.
      const bingoIds = round.players.filter((p) => playerHasBingo(p)).map((p) => p.id);
      if (bingoIds.length) {
        await tx.gamePlayer.updateMany({
          where: { id: { in: bingoIds } },
          data: { hasBingo: true },
        });
      }
      for (const player of realWinners) {
        const payout = winnerPayouts.get(player.id) || 0;
        await tx.gamePlayer.update({
          where: { id: player.id },
          data: { isWinner: true, winAmount: payout },
        });
        if (player.userId && payout > 0) {
          await tx.user.update({ where: { id: player.userId }, data: { balance: { increment: payout } } });
          await tx.transaction.create({
            data: {
              userId: player.userId,
              type: 'win',
              amount: payout,
              status: 'completed',
              reference: `game:${round.id}`,
            },
          });
        }
      }

      if (round.forcedWinner) {
        await tx.adminAction.create({
          data: {
            actionType: 'winner_override_used',
            details: `game:${round.id} forced:${round.forcedWinner.type}:${round.forcedWinner.userId || round.forcedWinner.name}`,
          },
        });
      }
    }, { timeout: 20000, maxWait: 10000 });
  } catch (err) {
    // Never leave the live round stranded in ENDED with no result after a
    // failed settlement. The caller can retry and the next tick continues.
    round.status = previous.status;
    round.winners = previous.winners;
    round.winnerIds = previous.winnerIds;
    round.payouts = previous.payouts;
    round.prizePool = previous.prizePool;
    round.offeredPrizePool = previous.offeredPrizePool;
    round.nextRoundAt = previous.nextRoundAt;
    for (const player of round.players) {
      if (player.isBot) {
        player.claimed = false;
        player.claimAt = 0;
      }
    }
    console.error('[engine] settlement failed:', err.message);
    throw err;
  }

  for (const p of realWinners) {
    if (!p.userId) continue;
    const user = await prisma.user.findUnique({
      where: { id: p.userId },
      select: { balance: true, bonusBalance: true },
    });
    emitToUser(p.userId, 'balance', {
      balance: user?.balance ?? 0,
      bonusBalance: user?.bonusBalance ?? 0,
    });
  }

  // Never include why the round ended (claim/bot/auto/exhausted): it would
  // tell players that a bot or a forced auto-settlement won.
  broadcast('game:ended', {
    roundId: round.id,
    winners: round.winners,
    winnerIds: round.winnerIds,
    prizePool: pool,
    offeredPrizePool: round.offeredPrizePool,
  });
  broadcastAll();
}

async function tick() {
  if (state.ticking) return;
  state.ticking = true;
  try {
    const round = state.current;
    if (!round) {
      await createRound();
      return;
    }
    const now = Date.now();
    if (round.status === 'WAITING') {
      await seatPendingBots(round, now);
      const auto = Number(getSettings().autoStart) !== 0;
      if (auto && now >= round.waitEndsAt) {
        await startCalling();
        await callNextNumber();
      }
    } else if (round.status === 'CALLING') {
      if (now >= round.nextCallAt) {
        await callNextNumber();
      }
      scheduleBotClaims();
    } else if (round.status === 'ENDED' && now >= round.nextRoundAt) {
      state.current = null;
      await createRound();
      return;
    }
    broadcastTick();
  } catch (err) {
    console.error('[engine] tick failed', err);
  } finally {
    state.ticking = false;
  }
}

export async function startEngine() {
  await refundStaleRounds();
  await createRound();
  state.timer = setInterval(tick, 1000);
  console.log('[engine] started');
}

export function stopEngine() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}

/**
 * Player picks one or more card numbers (1..432) while the round is open.
 * Each pick costs the round stake (20 ETB by default) and is charged
 * immediately. A card number is reserved for the whole round, so no one else
 * can pick it. The waiting window is the selection window (30s by default).
 */
export async function joinRound(user, selection = []) {
  const round = state.current;
  if (!round) throw new AppError('ቀጣዩ ዙር እየተዘጋጀ ነው። ከጥቂት ጊዜ በኋላ እንደገና ይሞክሩ።');
  if (round.status !== 'WAITING') throw new AppError('ይህ ዙር አስቀድሞ ተጀምሯል። ቀጣዩን ዙር ይጠብቁ።');
  if (user.isBanned) throw new AppError('ይህ መለያ ታግዷል።', 403);
  if (Date.now() >= round.waitEndsAt) {
    throw new AppError('የመምረጫ ጊዜው አልቋል። ቀጣዩን ዙር ይጠብቁ።');
  }
  if (state.joining.has(user.id)) {
    throw new AppError('ቀድሞ በመካሄድ ላይ ነው። እባክዎ ትንሽ ይጠብቁ።');
  }

  const raw = Array.isArray(selection) ? selection : selection == null ? [] : [selection];
  const slots = [...new Set(raw.map((v) => Math.floor(Number(v))).filter((v) => Number.isFinite(v)))];
  if (!slots.length) throw new AppError(`ከ1 እስከ ${MAX_CARDS} የካርድ ቁጥር ይምረጡ።`);
  if (slots.length !== raw.length) throw new AppError('እያንዳንዱን ካርድ አንድ ጊዜ ብቻ ይምረጡ።');
  if (slots.some((s) => s < 1 || s > MAX_CARDS)) {
    throw new AppError(`ካርድ ቁጥር ከ1 እስከ ${MAX_CARDS} መሆን አለበት።`);
  }
  const clash = slots.find((s) => round.taken.has(s));
  if (clash) throw new AppError(`ካርድ #${clash} አስቀድሞ ተመርጧል። ሌላ ቁጥር ይምረጡ።`);

  // Reserve the numbers synchronously so two players can never get the same one.
  state.joining.add(user.id);
  for (const slot of slots) round.taken.set(slot, user.id);

  const total = round.stake * slots.length;
  let charged = null;
  let committed = false;
  try {
    const fresh = await prisma.user.findUnique({ where: { id: user.id } });
    const split = splitBonusStake(total, fresh?.balance, fresh?.bonusBalance);
    if (!fresh || !split.enough) {
      throw new AppError('ቀሪ ሂሳብ በቂ አይደለም። እባክዎ መጀመሪያ ያስገቡ።');
    }

    const reserved = await prisma.user.updateMany({
      where: {
        id: user.id,
        balance: { gte: split.cashUsed },
        bonusBalance: { gte: split.bonusUsed },
      },
      data: {
        balance: { decrement: split.cashUsed },
        bonusBalance: { decrement: split.bonusUsed },
      },
    });
    if (reserved.count === 0) throw new AppError('ቀሪ ሂሳብ በቂ አይደለም። እባክዎ መጀመሪያ ያስገቡ።');
    charged = split;

    // The window may have closed while the balance was being checked.
    if (round.status !== 'WAITING' || Date.now() >= round.waitEndsAt) {
      throw new AppError('የመምረጫ ጊዜው አልቋል። ቀጣዩን ዙር ይጠብቁ።');
    }

    let player = round.players.find((p) => p.userId === user.id);
    const script = round.forcedScript;
    const forcedUserId =
      round.forcedWinner?.type === 'user' ? round.forcedWinner.userId : null;
    const alreadyHasScriptCard = Boolean(
      script && player?.cards?.some((card) => card === script.card),
    );
    let assignScriptCard = Boolean(
      script && forcedUserId === user.id && !alreadyHasScriptCard,
    );
    const generated = slots.map((slot) => {
      if (assignScriptCard) {
        assignScriptCard = false;
        return script.card;
      }
      return cardForSlot(round, slot);
    });
    const previousCardCount = player ? (player.cards?.length || 0) : 0;

    if (player) {
      const nextCards = [...player.cards, ...generated];
      const nextPaid = player.paidStake + total;
      const nextBonus = (player.bonusStake || 0) + split.bonusUsed;
      // Persist first so a failed write never leaves unpaid cards in memory.
      await prisma.gamePlayer.update({
        where: { id: player.id },
        data: { cards: JSON.stringify(nextCards), paidStake: nextPaid, bonusStake: nextBonus },
      });
      player.cards = nextCards;
      player.slots = [...(player.slots || []), ...slots];
      player.marks = [...ensureMarks(player), ...emptyMarks(generated)];
      player.autoMark = fresh.autoMark !== false;
      if (player.autoMark) markCalledNumbers(player.cards, player.marks, round.called);
      player.paidStake = nextPaid;
      player.bonusStake = nextBonus;
    } else {
      const row = await prisma.gamePlayer.create({
        data: {
          gameId: round.id,
          userId: user.id,
          cards: JSON.stringify(generated),
          paidStake: total,
          bonusStake: split.bonusUsed,
        },
      });
      player = {
        id: row.id,
        userId: user.id,
        isBot: false,
        name: fresh.firstName || fresh.username || `Player ${user.id}`,
        phone: fresh.phone || null,
        phone4: phone4From(fresh.phone),
        cards: generated,
        slots: [...slots],
        marks: emptyMarks(generated),
        autoMark: fresh.autoMark !== false,
        paidStake: total,
        bonusStake: split.bonusUsed,
        claimAt: 0,
        claimed: false,
        forced: false,
      };
      round.players.push(player);
    }
    // From here the cards are paid for and seated; a later bookkeeping failure
    // must not refund the stake or free the card numbers.
    committed = true;

    await prisma.transaction.create({
      data: {
        userId: user.id,
        type: 'stake',
        amount: total,
        status: 'completed',
        reference: `game:${round.id}`,
        meta: `bonus:${split.bonusUsed} cash:${split.cashUsed}`,
      },
    });
    await prisma.user.update({
      where: { id: user.id },
      data: { derash: { increment: Math.floor(total / 1000) } },
    });

    round.prizePool = prizePoolFor(round);
    await prisma.game.update({ where: { id: round.id }, data: { prizePool: round.prizePool } });

    const commissionTxIds = await creditCardPurchaseCommissions({
      user: fresh,
      gameId: round.id,
      slots,
      cashStakes: cashStakePerCard(slots.length, round.stake, split.cashUsed),
      stakeSantim: round.stake,
    });
    const previousCommissionTxIds = Array.from({ length: previousCardCount }, (_, index) =>
      Array.isArray(player.commissionTxIds) ? player.commissionTxIds[index] ?? null : null,
    );
    player.commissionTxIds = [...previousCommissionTxIds, ...commissionTxIds];

    const updated = await prisma.user.findUnique({
      where: { id: user.id },
      select: { balance: true, bonusBalance: true },
    });
    emitToUser(user.id, 'balance', {
      balance: updated.balance,
      bonusBalance: updated.bonusBalance,
    });
    emitToUser(user.id, 'you', getPlayerView(round, user.id));
    broadcastAll();

    // A paid card is the streak's check-in. A streak failure must never undo a
    // paid seat, so bookkeeping errors are logged and the join still succeeds.
    let streak = null;
    try {
      streak = await recordStreakPlay(user.id);
    } catch (err) {
      console.error('[streak] daily play could not be recorded:', err.message);
    }

    return {
      playerId: player.id,
      cards: player.cards,
      slots: player.slots,
      spent: player.paidStake,
      balance: updated.balance,
      bonusBalance: updated.bonusBalance,
      prizePool: round.prizePool,
      you: getPlayerView(round, user.id),
      streak,
    };
  } catch (err) {
    if (committed) {
      console.error('[engine] join bookkeeping failed after seating:', err.message);
      throw err;
    }
    for (const slot of slots) {
      if (round.taken.get(slot) === user.id) round.taken.delete(slot);
    }
    if (charged) {
      await prisma.user
        .update({
          where: { id: user.id },
          data: {
            balance: { increment: charged.cashUsed },
            bonusBalance: { increment: charged.bonusUsed },
          },
        })
        .catch(() => {});
    }
    throw err;
  } finally {
    state.joining.delete(user.id);
  }
}

/**
 * Removes one card from a player's waiting-round selection. The number is freed
 * and the stake is refunded so the player can choose a different card before
 * the round starts. Once calling begins, selections are locked.
 */
export async function deselectCard(user, cardNumber) {
  const round = state.current;
  if (!round || round.status !== 'WAITING' || Date.now() >= round.waitEndsAt) {
    throw new AppError('የመምረጫ ጊዜው አልቋል። የመረጡት ካርዶች ተቆልፈዋል።');
  }
  if (state.joining.has(user.id)) {
    throw new AppError('ቀድሞ በመካሄድ ላይ ነው። እባክዎ ትንሽ ይጠብቁ።');
  }

  const slot = Math.floor(Number(cardNumber));
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_CARDS) {
    throw new AppError(`ካርድ ቁጥር ከ1 እስከ ${MAX_CARDS} መሆን አለበት።`);
  }

  const player = round.players.find((p) => p.userId === user.id);
  if (!player) throw new AppError('በዚህ ዙር አይጫወቱም።');
  const cardIndex = (player.slots || []).indexOf(slot);
  if (cardIndex < 0) throw new AppError('ይህ ካርድ በምርጫዎ ውስጥ አልገኘም።');
  const commissionTxId = (player.commissionTxIds || [])[cardIndex] || null;
  const nextCommissionTxIds = (player.commissionTxIds || []).filter((_, index) => index !== cardIndex);

  state.joining.add(user.id);
  try {
    const nextCards = (player.cards || []).filter((_card, index) => index !== cardIndex);
    const nextSlots = (player.slots || []).filter((_slot, index) => index !== cardIndex);
    const nextMarks = ensureMarks(player).filter((_mark, index) => index !== cardIndex);
    // A forced winner keeps the scripted card while they still hold a card.
    const script = round.forcedScript;
    if (
      script &&
      round.forcedWinner?.type === 'user' &&
      round.forcedWinner.userId === user.id &&
      nextCards.length &&
      !nextCards.includes(script.card) &&
      player.cards?.[cardIndex] === script.card
    ) {
      nextCards[0] = script.card;
      nextMarks[0] = new Set();
    }
    const refund = Math.min(round.stake, Math.max(0, player.paidStake || 0));
    const refundSplit = splitBonusRefund(refund, player.bonusStake || 0);
    const nextPaid = Math.max(0, (player.paidStake || 0) - refund);
    const nextBonusStake = Math.max(0, (player.bonusStake || 0) - refundSplit.bonusRefund);
    const playerIndex = round.players.indexOf(player);
    const nextPool = computePayout({
      stakes: projectedPrizeStakes({
        players: round.players,
        stake: round.stake,
        botAuto: round.botAuto,
        botFloor: round.botFloor,
        realCardsDelta: -1,
        realStakeDelta: -refund,
      }),
      platformFeeRate: getSettings().platformFeeRate,
      realWinnerCount: 0,
    }).pool;

    await prisma.$transaction(async (tx) => {
      if (nextCards.length) {
        await tx.gamePlayer.update({
          where: { id: player.id },
          data: {
            cards: JSON.stringify(nextCards),
            paidStake: nextPaid,
            bonusStake: nextBonusStake,
          },
        });
      } else {
        await tx.gamePlayer.delete({ where: { id: player.id } });
      }
      if (refund > 0) {
        await tx.user.update({
          where: { id: user.id },
          data: {
            balance: { increment: refundSplit.cashRefund },
            bonusBalance: { increment: refundSplit.bonusRefund },
          },
        });
        await tx.transaction.create({
          data: {
            userId: user.id,
            type: 'refund',
            amount: refund,
            status: 'completed',
            reference: `game:${round.id}`,
            meta: `Card #${slot} deselected; bonus:${refundSplit.bonusRefund} cash:${refundSplit.cashRefund}`,
          },
        });
      }
      await tx.game.update({ where: { id: round.id }, data: { prizePool: nextPool } });
    });

    round.taken.delete(slot);
    player.cards = nextCards;
    player.slots = nextSlots;
    player.marks = nextMarks;
    player.paidStake = nextPaid;
    player.bonusStake = nextBonusStake;
    player.commissionTxIds = nextCommissionTxIds;
    if (!nextCards.length && playerIndex >= 0) round.players.splice(playerIndex, 1);
    round.prizePool = nextPool;

    if (commissionTxId) {
      await reverseCardPurchaseCommission(commissionTxId, {
        referenceUserId: user.id,
        note: `[game:${round.id}] Card #${slot} refunded`,
      });
    }

    const updated = await prisma.user.findUnique({
      where: { id: user.id },
      select: { balance: true, bonusBalance: true },
    });
    const view = getPlayerView(round, user.id);
    emitToUser(user.id, 'balance', {
      balance: updated?.balance ?? 0,
      bonusBalance: updated?.bonusBalance ?? 0,
    });
    emitToUser(user.id, 'you', view);
    broadcastAll();

    return {
      ok: true,
      card: slot,
      you: view,
      balance: updated?.balance ?? 0,
      bonusBalance: updated?.bonusBalance ?? 0,
      prizePool: round.prizePool,
    };
  } finally {
    state.joining.delete(user.id);
  }
}

export async function claimBingo(user) {
  const round = state.current;
  const player = round?.players.find((p) => p.userId === user.id);
  if (round?.status === 'ENDED' && player && round.winnerIds?.includes(player.id)) {
    return { ok: true, winners: round.winners, state: getStateForUser(user.id) };
  }
  if (!round || round.status !== 'CALLING') {
    throw new AppError(
      round?.status === 'ENDED'
        ? 'ሌላ ተጫዋች ቀድሞ ቢንጎ ብሏል። ቀጣዩን ዙር ይጠብቁ።'
        : 'ማመልከቻ የሚቻልበት ንቁ ዙር የለም።',
    );
  }
  if (!player) throw new AppError('በዚህ ዙር አይጫወቱም።');

  // A forced round belongs to the selected player. The draw never completes a
  // real opponent's second pattern, so this only catches a mid-round override
  // or a manual-marking edge. Use the ordinary rejected-claim message so the
  // player cannot tell that an override is active.
  const forcedPlayer = forcedPlayerFor(round);
  if (round.forcedWinner && forcedPlayer && player !== forcedPlayer) {
    throw new AppError('የተሳሳተ ጥያቄ — እስካሁን ቢንጎ የለዎትም። ጨዋታውን ይቀጥሉ።');
  }

  // Auto Marking players are judged on every called number, so a mark the
  // server has not applied yet can never cost them a valid claim.
  if (player.autoMark !== false) markCalledNumbers(player.cards, ensureMarks(player), round.called);
  if (!playerHasBingo(player)) {
    throw new AppError('የተሳሳተ ጥያቄ — እስካሁን ቢንጎ የለዎትም። ጨዋታውን ይቀጥሉ።');
  }

  await finishRound(player);
  return { ok: true, winners: round.winners, state: getStateForUser(user.id) };
}

/**
 * Per-player Auto Marking. Turning it ON immediately marks every called number
 * that is on the player's cards; turning it OFF leaves existing marks intact
 * and requires a tap for future calls.
 */
export async function setAutoMark(user, enabled) {
  const autoMark = Boolean(enabled);
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { autoMark },
    select: { autoMark: true },
  });

  const round = state.current;
  const player = round?.players.find((p) => p.userId === user.id);
  if (!player) return { autoMark: updated.autoMark, you: null };

  player.autoMark = updated.autoMark;
  if (player.autoMark) markCalledNumbers(player.cards, ensureMarks(player), round.called);
  emitToUser(user.id, 'you', getPlayerView(round, user.id));
  return { autoMark: updated.autoMark, you: getPlayerView(round, user.id) };
}

/** Records one manual mark for an Auto OFF player. */
export async function markNumber(user, cardIndex, number) {
  const round = state.current;
  if (!round || round.status !== 'CALLING') {
    throw new AppError('ማመልከቻ የሚቻልበት ንቁ ዙር የለም።');
  }
  const player = round.players.find((p) => p.userId === user.id);
  if (!player) throw new AppError('በዚህ ዙር አይጫወቱም።');
  if (player.autoMark !== false) {
    throw new AppError('Auto Marking ON ነው። ቁጥሮች በራስ-ሰር ይመረጣሉ።');
  }

  const index = Math.floor(Number(cardIndex));
  const n = Math.floor(Number(number));
  if (!Number.isInteger(index) || index < 0 || index >= (player.cards || []).length) {
    throw new AppError('ካርድ አልተገኘም።');
  }
  if (!Number.isInteger(n) || !round.called.has(n)) {
    throw new AppError('ይህ ቁጥር አልተጠራም።');
  }

  const marks = ensureMarks(player);
  const wasMarked = marks[index].has(n);
  const changed = wasMarked
    ? unmarkCard(player.cards, marks, index, n)
    : markCard(player.cards, marks, index, n);
  if (!changed) {
    throw new AppError('ይህ ቁጥር በካርድዎ ላይ አልተገኘም።');
  }

  const view = getPlayerView(round, user.id);
  emitToUser(user.id, 'you', view);
  return { ok: true, marked: !wasMarked, you: view };
}

export async function startRoundNow() {
  const round = state.current;
  if (!round) throw new AppError('No round is waiting.');
  if (round.status !== 'WAITING') throw new AppError('This round is already running.');
  await startCalling();
  await callNextNumber();
  broadcastAll();
}

export async function adminRoundDetails() {
  const round = state.current;
  if (!round) return null;
  return {
    ...getPublicState(),
    realCount: round.players.filter((p) => !p.isBot).length,
    realCards: round.players.filter((p) => !p.isBot).reduce((sum, p) => sum + (p.cards?.length || 0), 0),
    bots: round.players.filter((p) => p.isBot).map((p) => ({ id: p.id, name: p.name })),
    forcedWinner: round.forcedWinner,
    calledOrder: [...round.called],
    upcomingNumbers: [...round.deck].reverse(),
    realPlayers: round.players
      .filter((p) => !p.isBot)
      .map((p) => ({
        id: p.userId,
        name: p.name,
        bingo: playerHasBingo(p, round),
        cards: p.cards,
        cardCount: p.cards.length,
        numbers: p.slots || [],
      })),
  };
}
