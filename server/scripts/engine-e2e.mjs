// End-to-end check of the real engine: every round must end with one winner
// whose shown card highlights exactly 2 lines. Forced rounds must now run a
// normal length (24-45 calls for this table), be won by the forced player on
// the final call, and keep every other real player from completing even one
// line at any call.
// Run: DATABASE_URL=file:./dev.db node scripts/engine-e2e.mjs (local SQLite only)
import { prisma } from '../src/db.js';
import { loadSettings, setSetting } from '../src/settings.js';
import { setIO } from '../src/realtime.js';
import { startEngine, stopEngine, joinRound } from '../src/engine.js';
import { cardHasBingo, completedPatterns } from '../src/bingo.js';

// Exact highlighted lines: rows, both diagonals, the four corners. Columns are
// never winning patterns in this game.
const LINE_CELLS = [
  ...Array.from({ length: 5 }, (_, row) =>
    Array.from({ length: 5 }, (_, col) => [col, row]),
  ),
  Array.from({ length: 5 }, (_, i) => [i, i]),
  Array.from({ length: 5 }, (_, i) => [i, 4 - i]),
  [[0, 0], [4, 0], [0, 4], [4, 4]],
];

function exactLineCount(card, called) {
  let count = 0;
  for (const cells of LINE_CELLS) {
    if (cells.every(([col, row]) => card?.[col]?.[row] === 0 || called.has(card?.[col]?.[row]))) {
      count += 1;
    }
  }
  return count;
}

const plan = [
  { type: 'bot' }, { type: 'user' }, { type: 'none' }, { type: 'bot' }, { type: 'user', manual: true }, { type: 'none' },
];
await loadSettings();
const REAL_PLAYERS = 30;
const BOTS = 50;
for (const [k, v] of Object.entries({ botAuto: '0', botCount: String(BOTS), waitSeconds: '8', callIntervalMs: '1000', roundEndDelayMs: '2000' })) await setSetting(k, v);

const stamp = Date.now();
const users = [];
for (let i = 0; i < REAL_PLAYERS; i += 1) {
  users.push(await prisma.user.create({
    data: { telegramId: `e2e-${stamp}-${i}`, firstName: i === 0 ? 'Tester' : `Other${i}`, balance: 10_000_000 },
  }));
}
const forcedUser = users[0];

let index = 0;
const applyPlan = async () => {
  const p = plan[index];
  await setSetting('nextWinner', p && p.type !== 'none' ? JSON.stringify(p.type === 'user' ? { type: 'user', userId: forcedUser.id } : { type: 'bot' }) : 'none');
  for (const user of users) {
    await prisma.user.update({
      where: { id: user.id },
      data: { autoMark: !(p?.manual && user.id === forcedUser.id) },
    });
  }
};
await applyPlan();

function parseCards(player) {
  try {
    return JSON.parse(player.cards);
  } catch {
    return [];
  }
}

// Everything the result screen can show, plus what each real opponent held at
// every call of the round.
async function verifyRound(payload, forced) {
  const problems = [];
  const game = await prisma.game.findUnique({
    where: { id: payload.roundId },
    include: {
      calledNumbers: { orderBy: { id: 'asc' } },
      players: true,
    },
  });
  if (!game) return ['no game row for round'];

  const calledSeq = game.calledNumbers.map((c) => c.number);
  const calledSet = new Set(calledSeq);
  const winnerIds = new Set(payload.winnerIds || []);
  const winners = payload.winners || [];
  if (winners.length !== 1) problems.push(`expected 1 winner, got ${winners.length}`);

  const winnerRow = game.players.find((p) => winnerIds.has(p.id));
  const shown = winners[0];
  if (!shown?.card) {
    problems.push('winner payload has no card');
  } else {
    const marked = new Set(shown.marked || []);
    const patterns = completedPatterns(shown.card, marked);
    if (forced) {
      // A forced round must end on exactly the two scripted lines.
      if (patterns.length !== 2) problems.push(`shown card has ${patterns.length} patterns: [${patterns}]`);
      if (exactLineCount(shown.card, marked) !== 2) {
        problems.push(`shown card highlights ${exactLineCount(shown.card, marked)} lines`);
      }
    } else if (patterns.length < 2) {
      // An ordinary winner may pick up a third pattern during the claim window.
      problems.push(`shown card has ${patterns.length} patterns: [${patterns}]`);
    }
    const cardNumbers = new Set(shown.card.flat().filter(Boolean));
    if ([...marked].some((n) => !cardNumbers.has(n))) problems.push('shown marks contain numbers that are not on the card');
    if ([...marked].some((n) => !calledSet.has(n))) problems.push('shown marks contain numbers that were never called');
    if (winnerRow) {
      const ownCard = parseCards(winnerRow).some((card) => JSON.stringify(card) === JSON.stringify(shown.card));
      if (!ownCard) problems.push('shown card does not belong to the winner');
    }
  }

  // Only a forced round must keep every other real player below two patterns;
  // in an unforced round several real players can legitimately reach bingo.
  const others = game.players.filter((p) => !p.isBot && !winnerIds.has(p.id));
  if (forced) {
    for (const player of others) {
      if (player.hasBingo) problems.push(`real player ${player.id} saved with hasBingo`);
      const cards = parseCards(player);
      let showedLine = false;
      for (let i = 0; i < calledSeq.length && !showedLine; i += 1) {
        const prefix = new Set(calledSeq.slice(0, i + 1));
        for (const card of cards) {
          const lines = exactLineCount(card, prefix);
          if (lines > 0) {
            problems.push(
              `real player ${player.id} showed ${lines} completed line(s) at call ${i + 1}`,
            );
            showedLine = true;
            break;
          }
        }
      }
    }
  }

  // How many calls landed after the winner's card first reached bingo? Those
  // are the claim-window calls that used to add a third pattern.
  let bingoCall = 0;
  if (winnerRow) {
    const cards = parseCards(winnerRow);
    for (let i = 0; i < calledSeq.length; i += 1) {
      if (cardHasBingo(cards, new Set(calledSeq.slice(0, i + 1)))) { bingoCall = i + 1; break; }
    }
  }
  if (forced) {
    if (calledSeq.length < 24 || calledSeq.length > 45) {
      problems.push(`forced round length ${calledSeq.length} calls is outside a normal range`);
    }
    if (bingoCall !== calledSeq.length) {
      problems.push(`kept calling after the forced bingo (bingo at ${bingoCall}, ${calledSeq.length} calls)`);
    }
  }
  return { problems, calls: calledSeq.length, bingoCall, others: others.length };
}

const joined = new Set();
let failures = 0;
const done = new Promise((resolve) => {
  setIO({
    to: () => ({ emit() {} }),
    emit: async (event, payload) => {
      if (event === 'state' && payload.status === 'WAITING' && payload.id && !joined.has(payload.id)) {
        joined.add(payload.id);
        // Three real players join every round, so the forced rounds always have
        // other real cards that must stay below two patterns.
        for (const [offset, user] of users.entries()) {
          joinRound(user, [1 + ((payload.id + offset) % 400)]).catch((e) => console.log('join err', e.message));
        }
      }
      if (event !== 'game:ended') return;
      const p = plan[index];
      const w = (payload.winners || [])[0];
      const verdict = await verifyRound(payload, p.type !== 'none');
      const problems = Array.isArray(verdict) ? verdict : verdict.problems;
      const forcedOk = p.type === 'none' || (p.type === 'user' ? w?.name === 'Tester' : !!w?.name && w.name !== 'Tester' && !w.name.startsWith('Other'));
      if (!forcedOk) problems.push(`rounded ended for ${w?.name} instead of the forced ${p.type}`);
      if (problems.length) failures += 1;
      const detail = Array.isArray(verdict) ? '' : ` calls=${verdict.calls} bingoAt=${verdict.bingoCall} opponents=${verdict.others}`;
      console.log(`round ${index + 1} forced=${p.type}${p.manual ? '(manual)' : ''} winner=${w?.name}${detail} ${problems.length ? `FAIL ${problems.join('; ')}` : 'OK'}`);
      index += 1;
      if (index >= plan.length) resolve();
      else await applyPlan();
    },
  });
});
await startEngine();
await done;
stopEngine();
console.log(failures ? `${failures} FAILED` : 'ALL OK');
process.exit(failures ? 1 : 0);
