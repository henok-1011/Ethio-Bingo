# Ethio Bingo — Telegram Mini App

A complete Ethiopian 75-ball bingo platform: a Telegram Mini App for players, a real-time
server-authoritative game engine, an admin panel for game/payment/agent control, and an agent
dashboard with referral commissions.

Stack: **React + Vite** (player app, admin, agent), **Node.js + Express + Socket.IO**, **Prisma**
(PostgreSQL in production, SQLite for zero-config local dev), **JWT + Telegram initData** auth,
server-side RNG / win validation / wallet ledger.

Docs: [`DEPLOY-RENDER.md`](./DEPLOY-RENDER.md) (free, no credit card) · [`DEPLOY.md`](./DEPLOY.md)
(VPS / Oracle) · [`SETUP.md`](./SETUP.md) · [`RUN.md`](./RUN.md).

---

## 1. Quick start

```bash
# 1. Install (already includes both workspaces)
npm install

# 2. Create your local env (already present in this workspace)
cp server/.env.example server/.env

# 3. Create the database and seed admin + demo agent
npm --workspace server run db:sqlite
npm --workspace server run seed

# 4. Run API on :4000 and Vite on :5173
npm run dev
```

Open **http://localhost:5173** for the player app (dev login), **/admin** for the admin panel and
**/agent** for the agent dashboard.

Seeded accounts (change them in `server/.env`):

| Role  | Email            | Password     |
|-------|------------------|--------------|
| Admin | admin@bingo.et   | Admin@12345  |
| Agent | agent@bingo.et   | Agent@12345 (referral code `AGDEMO`) |

Local environment lives in `server/.env` (created for you, gitignored). `DEV_MODE=true` allows
browser login without Telegram; **never enable it in production**.

Production build:

```bash
npm run build      # builds web/dist, served by the API
npm start          # http://localhost:4000
```

---

## 2. Project structure

```
.
├── Dockerfile / docker-compose.yml / docker-compose.prod.yml / .dockerignore
├── render.yaml                   # Render blueprint (free plan, no card)
├── .github/workflows/            # scheduled Neon backup
├── deploy
│   ├── oracle-bootstrap.sh       # one-command VPS install (Docker, Caddy, pg_dump cron)
│   └── neon-backup.sh            # pg_dump export with retention pruning
├── package.json                  # npm workspaces + dev/build scripts
├── server
│   ├── .env.example
│   ├── prisma
│   │   ├── schema.prisma         # full database schema (PostgreSQL)
│   │   ├── migrations/           # versioned SQL, applied on every boot
│   │   └── seed.js               # defaults, admin, demo agent
│   ├── scripts
│   │   ├── startup.mjs           # container boot: migrate -> seed -> server
│   │   ├── schema-sqlite.mjs     # generates the SQLite schema used by local dev
│   │   └── smoke.js              # end-to-end HTTP test (20 checks)
│   ├── test/payments.test.js     # parser + card/pattern tests
│   ├── uploads/                  # uploaded media (served at /uploads)
│   └── src
│       ├── index.js              # Express + Socket.IO + static web build
│       ├── engine.js             # rounds, calling, bots, claims, payouts
│       ├── bingo.js              # card generation, pattern validation
│       ├── wallet.js             # deposits, withdrawals, adjustments, agent payouts
│       ├── payments.js           # Telebirr / CBE SMS parsers
│       ├── agents.js             # attribution + commission calculations
│       ├── analytics.js          # admin KPIs, series, CSV exports
│       ├── settings.js           # cached platform settings
│       ├── auth.js               # Telegram HMAC, JWT, RBAC
│       ├── telegram.js           # broadcast via Bot API
│       ├── realtime.js / paths.js / util.js / db.js
│       └── routes
│           ├── auth.js           # player login, staff login
│           ├── player.js         # game, wallet, referral
│           ├── admin.js          # control, analytics, users, withdrawals, agents
│           └── agent.js          # agent dashboard API
└── web
    ├── index.html                # Telegram WebApp SDK
    ├── vite.config.js            # /api, /uploads, /socket.io proxy
    └── src
        ├── main.jsx / App.jsx / styles.css
        ├── api.js / format.js / telegram.js
        ├── components/{Toast,StaffLogin,Charts}.jsx
        ├── player/{PlayerApp,TopBar,GameScreen,WalletScreen,WithdrawScreen}.jsx
        ├── admin/{AdminApp,Overview,GameControl,Users,Withdrawals,Agents,Audit}.jsx
        └── agent/AgentApp.jsx
```

---

## 3. Game mechanics

- 5×5 cards, columns **B 1–15, I 16–30, N 31–45, G 46–60, O 61–75**, free center.
- A win needs **at least two completed pattern types**. On this 5×5 card: **Diagonal** is both
  corner-to-corner lines (an X), **Upward** is the bottom-left→top-right diagonal, **Downward** is the
  top-left→bottom-right diagonal, **Four Corners** is the four corner cells, and **Horizontal** is any
  completed row. One pattern alone is not enough; the ten possible pairs are the winning combinations.
  A diagonal already contains the four corners, so corners are not counted a second time when a
  diagonal is complete.
- **Auto Marking is per player.** ON marks called numbers on the player's cards automatically;
  OFF leaves them unmarked until the player taps the matching cell. Only marked cells count toward
  patterns, and the same two-pattern winner rules apply in both modes.
- Round lifecycle: `WAITING` (entry window, countdown) → `CALLING` (one number every
  `callIntervalMs`) → `ENDED` (result + next-round countdown).
- The server owns the shuffled deck, cards, calls and validation. A false claim blocks that player
  for the rest of the round; repeated claims return an error.
- Payout: the **advertised pot** counts every occupied seat (real cards and bot seats) and is the
  amount paid when a real player wins. The platform keeps its fee (`platformFeeRate`, 20% by
  default) on real stakes; any bot-funded part of the pot is a platform top-up, recorded as a
  negative platform fee. All real players with at least two completed patterns when the round ends
  split the **whole advertised pot** (remainder santim go to the first winners). A bot may trigger
  the end of the round, but **bots never receive real money**; if only bots win, no real payout is
  made.
- Bots join each round per admin setting with random male Ethiopian first names (some with a chat emoji)
  and cards. Their card purchases are
  spread across the waiting window, so the table fills gradually instead of every bot appearing
  the instant the picker opens. Auto mode varies the table each round and never exceeds the number
  entered in the bot-count field; manual mode uses that exact count and keeps it for the round. They
  claim with a 3–6 s human-like delay and hold while a
  real player already has bingo, giving that player a few seconds to claim first. With a forced
  human winner, bots are held until that player claims (or the deck runs out), and the draw is
  paced to a normal-length round (roughly 28–36 calls) before steering toward that player's card,
  while avoiding numbers that would give another real player a second completed pattern when
  possible. The final override still decides the winner if the round ends first.
- Card numbers are **1–432**. A player picks specific numbers during the 30-second waiting window
  and each pick costs 20 ETB (the configured stake), charged immediately and atomically. A number
  can only be bought once per round by anyone, and a player may buy as many numbers as they can
  afford until the window closes.
- If no real player has two completed patterns, the round ends with no cash payout (stakes remain
  platform revenue).
- All picks are deducted atomically before a card is assigned; if the server restarts mid-round the
  engine **refunds every real stake** from the interrupted round.

Money is stored as **integer santim** (1 ETB = 100 santim) everywhere.

---

## 4. Player Mini App

- **Top bar:** balance, Derash points, players, stake per card, current call.
- **B I N G O master board:** every called number, latest call highlighted.
- **Cards:** Auto Marking ON marks calls automatically; OFF shows the called numbers for manual
  tapping. Cards are horizontally scrollable for multi-card purchases.
- **Actions:** pick numbered cards 1–432 (tap = buy that number for 20 ETB), live spent/prize
  estimate before the call, big Bingo! claim button, 30-second selection countdown, winner banner.
- **Wallet:** available balance, transaction history (with the exact empty state copy), Telebirr and
  CBE deposit methods with the exact Amharic instructions, then receipt-link verification.
- **Withdrawal:** the exact Amharic manual-withdrawal notice, amount, bank, account number, holder
  name, live summary panel (`PENDING APPROVAL`, `15 - 30 Minutes`), submit button, history.
- **Voice:** recorded male Amharic announcements for every called number, served as MP3 clips so
  every device sounds the same; clips are downloaded and cached locally before playback. Toggle in
  the game header (also globally disableable by admins).
- **Agent tab** appears for agent-role players and links to the agent dashboard.

All Amharic strings from the specification are used verbatim in `WalletScreen.jsx` /
`WithdrawScreen.jsx`.

### Telegram setup

1. Create a bot with **@BotFather**, copy the token to `TELEGRAM_BOT_TOKEN`.
2. Set `TELEGRAM_BOT_USERNAME` (without `@`) and a public HTTPS `PUBLIC_URL`.
   Full step-by-step instructions are in [`RUN.md`](./RUN.md).
3. In BotFather: `/newapp` (or Menu Button) → set the Mini App URL to your deployed HTTPS URL.
4. Referral links are generated as `https://t.me/<bot>?start=<CODE>`; the app reads
   `start_param`/`?start=` and links the user permanently to that agent.

With no bot token, the server runs in `DEV_MODE` for local browser testing and reports broadcasts as
simulated.

---

## 5. Payments

### Deposit verification

There is **no Chapa and no payment gateway integration**. The player pays the platform Telebirr/CBE
account directly, then pastes the **receipt link** the provider gave them:

`POST /api/wallet/deposit/verify-link` `{link}`

`server/src/receipts.js` fetches that official receipt page/API server-side and reads the amount,
status, transaction reference and receiving account. Verification rules:

- only official hosts are fetched (`transactioninfo.ethiotelecom.et`, `mbreciept.cbe.com.et`,
  `mb.cbe.com.et`, `cbepay1.cbe.com.et`) over HTTPS — user-supplied URLs are never fetched blindly;
- the money must have gone to the configured account (`DEPOSIT_TELEBIRR_ACCOUNT` /
  `DEPOSIT_CBE_ACCOUNT`, defaulting to `0972449537` (Leul) and `1000574677487` (SILMA));
- the receipt reference is unique — resubmitting the same receipt returns `409`;
- amounts up to `maxAutoVerify` are credited instantly and the wallet/ledger updated;
- unreadable pages, CBE PDF receipts, account mismatches and amounts above the threshold create a
  `PENDING_REVIEW` deposit, approved or rejected in **Admin → Withdrawals → Deposit review** (the
  admin sees the receipt link and can enter the amount);
- deposits do not pay agent commission; only the cash part of successful card purchases does.

Telebirr's receipt page is sometimes reachable only from Ethiopian networks and CBE's public API
headers are undocumented; both failures fall back to manual review rather than crediting money, and
`CBE_APP_ID` / `CBE_APP_VERSION` can override the headers. The legacy SMS parser
(`POST /api/wallet/deposit/verify`, `server/src/payments.js`) only exists behind the `smsAllowed`
setting / `ALLOW_SMS_VERIFICATION=true` and is off by default.

Withdrawals are always manual: request reserves the balance, admin sends money, then approves
(rejection refunds automatically).

---

## 6. Agent referral & commissions

Attribution is permanent (`users.referredByAgentId` + `referrals` row) and self-referral is blocked.
The agent commission is a configurable **per-card rate, 0.50 ETB by default**, paid only on the
cash part of a successful card purchase by a referred player. Bonus money pays no agent commission:
a card bought fully with bonus pays 0, and a mixed bonus + cash card pays the rate pro rata for its
cash part. Admins set it in **Admin → Game Control → Agent commission settings**, entered in ETB
(0.50 = 50 santim). Deposits, activity levels, gameplay stakes and all other events pay no
commission. If a card is deselected or refunded in the waiting window, its commission is reversed.

| Event | Formula | Default |
|-------|---------|---------|
| Card purchase commission | `agentCardCommission` pro rata on each card's cash part | 0.50 ETB per full-cash card (configurable) |
| Minimum agent withdrawal | `agentMinWithdraw` | 50 ETB |

A referred user becomes “active” on their first paid stake. Each cash-funded card purchase creates a
separate `agent_transactions` row and increases `commissionBalance`/`totalEarned`; bonus-only cards
create no row; refunds create a reversal row and reduce both balances. The agent and admin can see the full ledger. Agent withdrawals use the
same reserve → approve/reject flow as player withdrawals.

**Agent dashboard (`/agent`):** referral link with copy button, overview KPIs, referral table with
masked invited players and their join/activity/commission records, full commission ledger, withdrawal
form and history, marketing messages.

**Admin agent tools:** promote any user (creates agent login + permanent code), list performance,
enable/disable, adjust commission balance with reason, review pending agent withdrawals, inspect
referral downline and ledger.

---

## 7. Admin panel

- **Overview:** deposits, withdrawals, platform revenue, agent commissions, net revenue, prize payouts,
  cash & reconciliation (verified Telebirr/CBE deposits minus approved player and agent withdrawals,
  plus owed player/agent balances and net after liabilities), players, active daily/weekly/monthly,
  rounds, average stake/players, biggest win, GMV, 14-day line and bar charts, money-flow donut,
  pending queues, CSV exports.
- **Game control:** live round state (status, players, calls, pool, timer, forced winner, real
  players and their bingo state), a standing bot winner override (kept for every round with a fresh bot
  name and card number until cleared) and a one-time player override, game settings (stake, auto
  maximum / manual bot count, wait time, call interval, round
  delay, fee %, auto-start, global voice, min withdrawal, auto-verify limit), start round now,
  audited next-winner override (specific player or a bot), Telegram broadcast with an optional image.
- **Users:** search, balances, referral info, expandable detail with ledger/games/referrals,
  audited balance adjustments, ban/unban.
- **Withdrawals:** player/agent tabs with approve/reject + notes, plus deposit manual review.
- **Agents:** promote, list, enable/disable, adjust, full downline and ledger.
- **Audit log:** every sensitive action (settings, overrides, adjustments, approvals, broadcasts,
  round creation/winner override usage).

---

## 8. API reference

All authenticated routes use `Authorization: Bearer <JWT>`.

### Auth
| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/telegram` | `{initData}` or dev `{devTelegramId,startParam}` → player JWT + user |
| POST | `/api/auth/staff/login` | email/password → admin or agent JWT |
| GET | `/api/auth/staff/me` | current staff account |

### Player
| Method | Path |
|---|---|
| GET | `/api/me` (user, agent info, config, wins today, pending items) |
| GET | `/api/game/state` (public state + your cards) |
| POST | `/api/game/join` `{cards:[1..432]}` (one entry = one 20 ETB pick) |
| POST | `/api/game/claim` |
| POST | `/api/game/auto-mark` `{enabled:true|false}` (per-player setting) |
| POST | `/api/game/mark` `{cardIndex,number}` (manual marking when AUTO is OFF) |
| GET | `/api/game/history` |
| GET | `/api/wallet/transactions` · `/wallet/deposits` · `/wallet/withdrawals` |
| POST | `/api/wallet/deposit/verify-link` `{link}` (Telebirr/CBE receipt link) |
| POST | `/api/wallet/deposit/verify` `{sms}` (legacy, off by default) |
| POST | `/api/wallet/withdrawals` `{amount,bank,accountNumber,accountName}` |
| GET | `/api/my-referral` |

### Admin (`/api/admin`, role `admin`)
`GET /overview`, `GET/PATCH-ish /settings` (`PUT`), `GET /users`, `GET /users/:id`,
`POST /users/:id/adjust`, `POST /users/:id/ban`, `GET /withdrawals`,
`POST /withdrawals/:id/approve|reject`, `GET /deposits`, `POST /deposits/:id/approve|reject`,
`GET /agent-withdrawals`, `POST /agent-withdrawals/:id/approve|reject`,
`GET /agents`, `GET /agents/:id`, `POST /agents/promote`, `POST /agents/create`,
`POST /agents/:id/toggle`, `POST /agents/:id/adjust`, `GET /game/state`, `POST /game/start`,
`POST /game/next-winner`, `POST /broadcast`, `GET /audit`,
`GET /export?type=users|transactions|withdrawals|agents`.

### Agent (`/api/agent`, role `agent`)
`GET /me`, `GET /referrals`, `GET /earnings`, `GET /withdrawals`, `POST /withdrawals`.

### WebSocket (Socket.IO)
Auth via `auth.token` (player JWT). Events emitted by the server:
`state` (public round snapshot), `you` (your cards/claim block/win), `number` (new call),
`game:started`, `game:ended` (winners + ids), `balance`, `agent:balance`.

---

## 9. Database schema

`server/prisma/schema.prisma` defines:

- `User` (telegram id, withdrawable balance, play-only bonus, derash, role, `referredByAgentId`, ban/played flags, autoMark)
- `Agent`, `Referral`, `AgentTransaction`, `AgentWithdrawal`, `StaffAccount`
- `Game`, `GamePlayer` (cards JSON, bot flag, win), `CalledNumber`
- `Transaction` (deposit/withdrawal/stake/win/bonus/refund/adjustment ledger)
- `Deposit`, `Withdrawal` (manual approval flow)
- `PlatformSetting` (fees, timers, bot count, commission rates, next winner)
- `VoiceFile`, `AdminAction`

The canonical schema targets PostgreSQL. Local development still uses SQLite with no setup:
`npm run db:sqlite` generates `prisma/schema.sqlite.prisma` from the same models and pushes `dev.db`
(`npm run setup` and `npm run dev` do it for you). For a real Postgres database, point
`DATABASE_URL` at it and run `npm run db:deploy` in `server/`. The schema ships as versioned
migrations in `server/prisma/migrations/`, which the container applies on every boot.

---

## 10. Real-time & scale notes

The round lives in one process (Node memory) with every call persisted to `called_numbers`. This is
ideal for one container. For horizontal scaling, move the engine to a single worker and use the
Socket.IO Redis adapter + a shared store; stake/win movements are already transactional and safe.

---

## 11. Security & fraud prevention

- Telegram `initData` HMAC checked against the bot token, with 24 h freshness; JWT is role-scoped.
- `DEV_MODE` bypass is disabled in the Docker compose default.
- All RNG, cards, calls, claims and payouts are server-side; the client only renders state.
- Atomic conditional balance updates (no negative balances / double spends), unique transaction refs.
- Rate limits on login and deposit verification; 1 MB JSON limit; helmet; CORS allow-list.
- Admin actions are audited; withdrawals and balance changes carry reasons.
- Referral guards: self-referral rejected, disabled agents cannot attract new referrals, attribution
  cannot be overwritten, downline names masked for agents.
- **Operational gaps to close before real money:** provider webhook verification instead of SMS
  pattern matching, KYC/AML policy, device/IP referral-fraud checks, 2FA for admins, audit-log
  retention, HTTPS-only deployment, and off-site storage for the ledger backups.

---

## 12. Deployment

Two supported targets, each documented end to end:

| Target | Credit card | Guide |
|--------|-------------|-------|
| **Render free + Neon Postgres** (no VPS at all) | Not needed | [`DEPLOY-RENDER.md`](./DEPLOY-RENDER.md) |
| **VPS / Oracle Always Free** (Docker + Caddy HTTPS) | Needed for Oracle/AWS/GCP | [`DEPLOY.md`](./DEPLOY.md) |

Both run the same image and the same boot sequence: `server/scripts/startup.mjs` waits for
PostgreSQL, applies `prisma migrate deploy` with retries, seeds idempotently, then starts the API and
serves the built web app.

Docker (VPS):

```bash
cp server/.env.example .env   # set JWT_SECRET, POSTGRES_PASSWORD, PUBLIC_URL, bot token
docker compose up --build -d
```

`docker-compose.yml` starts `postgres:16-alpine` alongside the app; data lives in the `bingo-pgdata`
volume and uploads in `bingo-uploads`. `docker-compose.prod.yml` adds Caddy for HTTPS. `render.yaml`
declares the same service for Render (Docker, free plan, `/api/health` check, 384 MB heap cap).

Set `DEV_MODE=false`, a strong `JWT_SECRET`, a `POSTGRES_PASSWORD`, `PUBLIC_URL`,
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`. Telegram only opens Mini Apps over HTTPS.

Operational facts:

- **Health:** `GET /api/health` runs `SELECT 1` and returns `200 {"ok":true,"db":"up"}`, or `503`
  with `"db":"down"` while PostgreSQL is unreachable. Point uptime monitors and platform health
  checks at it.
- **Schema changes:** edit `schema.prisma`, run `npm run db:migrate -- --name <change>` in `server/`,
  and commit the generated SQL in `prisma/migrations/`. Never edit an applied migration. Local SQLite
  stays in sync through `npm run db:sqlite`.
- **Backups:** `deploy/neon-backup.sh` dumps `DATABASE_URL` to a timestamped `.sql.gz` with retention
  pruning and a Docker fallback when `pg_dump` is missing;
  `.github/workflows/neon-backup.yml` runs it daily and keeps 14 days of artifacts. On a VPS,
  `deploy/oracle-bootstrap.sh` installs a nightly `pg_dump` cron.
- **One instance only:** the game engine keeps rounds in memory, so never enable autoscaling or run
  two app containers against the same database.

---

## 13. Voice (Amharic, male)

Every call is a recorded male Amharic clip: `web/public/audio/calls/1.mp3` … `75.mp3` plus
`start.mp3` and `bingo.mp3`. Playback needs no speech engine, so phones with no Amharic voice
(common in Telegram's Android WebView) sound exactly like every other device. All clips are
downloaded with limited concurrency, stored in Cache Storage and in memory, and a call waits for
its own clip instead of going silent when the network is slow.

`web/src/voice.js` uses these recorded clips only. If a clip request fails, it retries the same
clip; it never switches to a remote stream or device speech, so the caller voice stays consistent.
Players can tap any call in the `ጥሪዎች` rail to hear it again.

To regenerate the clips with an Azure Speech key (voice `am-ET-AmehaNeural`, free F0 tier):

```bash
cd web
AZURE_SPEECH_KEY=... AZURE_SPEECH_REGION=eastus npm run voice:generate
```

---

## 14. Verification performed

- `npm --workspace server test` — 41/41 (payout split, card/pattern logic, auto/manual marking,
  agent commission rules, receipt-link parsing and review routing).
- `prisma migrate deploy` against PostgreSQL 16 — fresh database becomes 16 tables, a second run is a
  no-op, and a pre-migration database is detected (`P3005`) with the exact baseline command.
- `deploy/neon-backup.sh` — dump validated (header check), retention pruning, and a restore into a
  fresh database (16 tables, no errors).
- `npm --workspace web run build` — Vite production build succeeds.
- `npm --workspace server run smoke` — 23/23 end-to-end checks against a live server: health, admin
  login, settings update, referral registration, receipt link sent to review, duplicate receipt
  rejection, admin approval credit, agent deposit bonus, waiting round, join/stake deduction, Bingo
  claim, win payout, ledger entries, agent gameplay commission, admin analytics.

The smoke test flips the game to a fast, bot-free round and restores the defaults afterwards.
