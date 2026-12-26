// Local demo player for checking the combined Mini App without Telegram.
// Run only on a local/dev database: `npm run demo:seed` inside server.
// It is not part of the production seed.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const balanceEtb = Number(process.env.DEMO_BALANCE_ETB || 50000);
const fishPoints = Number(process.env.DEMO_FISH_POINTS || 500);

async function main() {
  if (!String(process.env.DATABASE_URL || '').startsWith('file:')) {
    throw new Error('seed-demo only runs on the local SQLite database.');
  }
  const data = {
    firstName: 'Demo',
    username: 'demo',
    balance: Math.round(balanceEtb * 100),
    fishPoints: Math.round(fishPoints),
    isBanned: false,
  };
  const user = await prisma.user.upsert({
    where: { telegramId: 'dev-demo' },
    update: data,
    create: { telegramId: 'dev-demo', ...data },
  });
  console.log(`Demo player ready: id=${user.id} balance=${balanceEtb} ETB fishPoints=${fishPoints}`);
  console.log('Open: http://localhost:4000/?dev=demo');
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
