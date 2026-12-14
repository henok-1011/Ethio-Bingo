# Deploy on Render (free, no credit card)

Render is the cheapest way to run this app without a card **and** without rewriting it: it runs the
existing `Dockerfile` as one long-lived Node process, so Socket.IO and the in-memory game engine work
exactly as they do on a VPS.

What you need: a GitHub repo (already have one), a free Neon account, a free Render account, and the
bot token from @BotFather. No card at any step.

Trade-offs of the free plan (read before you rely on it for real money):

| Limit | Effect | Mitigation |
|---|---|---|
| Sleeps after 15 min without traffic | First player waits ~60 s | Free uptime monitor pings `/api/health` every 5 min |
| 750 instance-hours / month | One always-warm service uses ~744 | Only one service — never scale above 1 |
| 0.1 CPU, 512 MB RAM | Fine for a small room, tight beyond that | Upgrade to Starter ($7) when revenue allows |
| Ephemeral filesystem | Only admin voice clips are files and are lost on redeploy | Re-upload clips in the admin panel after a deploy |
| 5 GB bandwidth / month | Extra use costs $0.15/GB, or the service stops without a card | Text responses are gzipped, assets are cached, and the game sends full state only on change |
| 100 Neon CU-hours / month | The engine runs rounds 24/7, so the database never scales to zero: at the 0.25 CU minimum that is ~400 h, i.e. ~16 days | Run the keep-alive monitor only during game hours (see step 5) |

The game must run as a **single instance** (rooms and timers live in memory), so do not enable
autoscaling on any host.

---

## 1. Create the database (Neon, free, no card)

1. Sign up at <https://neon.tech> (GitHub login works, no payment method asked).
2. Create a project, region **Frankfurt** (closest to Ethiopia among free options).
3. Copy the connection string. Use the **direct** hostname — the one *without* `-pooler` —
   because the container runs `prisma migrate deploy` on every boot:

   ```
   postgresql://USER:PASSWORD@ep-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require
   ```

4. Keep it for step 3. The schema, seed and admin/agent accounts are created automatically on the
   first boot; there is nothing to run by hand.

> Supabase free (500 MB, pauses after ~1 week idle) also works if you prefer it — same
> `DATABASE_URL` shape, keep `?sslmode=require`. Neon is preferable because it does not pause.

## 2. Prepare your secrets

```bash
openssl rand -hex 32        # JWT_SECRET (or let Render generate it)
openssl rand -base64 18     # ADMIN_PASSWORD / AGENT_PASSWORD
```

Use passwords you are willing to lose — the seed writes them into the database on every boot.

## 3. Create the service from the blueprint

1. Push this repo to GitHub (already done).
2. Render Dashboard → **New** → **Blueprint** → select the repo → **Apply**.
   `render.yaml` creates one Docker web service named `ethio-bingo` in Frankfurt, free plan,
   health check on `/api/health`.
3. Render prompts for the `sync: false` values — paste:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | the Neon string from step 1 |
   | `PUBLIC_URL` | `https://ethio-bingo-xxxx.onrender.com` (exact host shown after creation) |
   | `CORS_ORIGIN` | same value as `PUBLIC_URL` |
   | `TELEGRAM_BOT_TOKEN` | from @BotFather |
   | `TELEGRAM_BOT_USERNAME` | e.g. `etioricabingo_bot` (no `@`, no `https://t.me/`) |
   | `ADMIN_PASSWORD`, `AGENT_PASSWORD` | from step 2 |
   | `DEPOSIT_TELEBIRR_ACCOUNT` / `_NAME`, `DEPOSIT_CBE_ACCOUNT` / `_NAME` | your deposit accounts |

4. Deploy. The first boot builds the web app, applies the Prisma migrations, seeds settings and
   staff accounts, then starts the server. Watch the log for `Seed complete` and
   `listening on`.

If the URL is not known when the blueprint asks for it, deploy once with a placeholder, copy the
real `https://…onrender.com` from the dashboard, fix `PUBLIC_URL` and `CORS_ORIGIN`, and redeploy.
Wrong values here break Telegram auth and referral links — `DEV_MODE` must stay `false`.

## 4. Verify

```bash
curl https://ethio-bingo-xxxx.onrender.com/api/health
# {"ok":true,"db":"up","time":"..."}

cd server
BASE_URL=https://ethio-bingo-xxxx.onrender.com npm run smoke
```

The smoke script exercises auth, the game endpoints and the WebSocket handshake against the live
service.

## 5. Keep it awake (free)

1. Create a free monitor at <https://uptimerobot.com> (HTTP(s), no card).
2. URL `https://ethio-bingo-xxxx.onrender.com/api/health`, interval **5 minutes** (it returns 503
   when the database is down, so the monitor doubles as a database alert).
3. Do not ping `/`, `/robots.txt` or static files: Render answers those without waking the service.

Render budget: 750 h/month against a ~744 h month, so this single service is all you get. A second
free web service would exhaust the allowance and both would stop before month end.

Neon budget — the clock that runs out first: the free plan includes **100 CU-hours per project per
month**, and 0.25 CU is the smallest compute. That is **~400 hours, about 16 days**, and the engine
never idles — it creates a round, calls numbers and writes `CalledNumber` rows around the clock, so
the database never reaches its 5-minute scale-to-zero. Pinging `/api/health` 24/7 therefore
*guarantees* the database suspends mid-month, and API calls start failing until the month rolls over.

Pick one:

- **Game hours only (recommended, stays free forever).** Set the monitor's schedule to the hours you
  actually run rounds, e.g. 18:00–24:00. Six hours a day is ~180 h of compute, or ~45 CU-hours/month.
  Render usage drops the same way (~180 of 750 h). Players outside the window wait ~60 s for a cold
  start and land in an idle lobby.
- **24/7.** Works, but plan on upgrading Neon (Launch, ~$0.106/CU-hour) or moving the database onto
  the Oracle VM from `DEPLOY.md` before day 16.

Whichever you choose, keep the monitor at 5 minutes — the failure mode it prevents (a 60 s cold start
for every first player) is worse than the hours it costs you.

## 6. Point Telegram at it

In @BotFather:

- `/newapp` → pick your bot → set the Web App URL to the `https://…onrender.com` address, **or**
  `/myapps` → your app → *Edit Web App URL*.
- Mini Apps require HTTPS; the `onrender.com` certificate satisfies this, no domain purchase needed.
- `/setdomain` is only for the Login Widget and is not needed for a Mini App.

Open the bot, launch the Mini App, log in, and play one round. Admin panel: `/admin`, agent
dashboard: `/agent`.

## 7. Operating notes

- **Boot is retried, not fatal.** The container waits for PostgreSQL before touching the schema:
  `server/scripts/startup.mjs` retries `prisma migrate deploy` and the seed with exponential backoff (10
  attempts, ~2 min by default) before starting the server, so a slow Neon start no longer turns into
  a Render restart loop.
- **Health means the database is reachable.** `/api/health` runs a `SELECT 1` (cached 5 s) and
  answers `200 {"ok":true,"db":"up"}` only when it succeeds; it returns `503` with `db:"down"`
  during a database outage. Render and the uptime monitor both key off this.
- **Deploys** are triggered by pushes to `main` (`autoDeploy: true`). Each deploy wipes the container
  filesystem: re-upload voice clips afterwards. Balances, games and users live in Postgres and are
  unaffected.
- **Backups**: Neon free keeps a short point-in-time history, which is not a backup strategy for a
  ledger. Run `deploy/neon-backup.sh` (needs only `DATABASE_URL`; falls back to Docker when `pg_dump`
  is not installed) or enable the scheduled `.github/workflows/neon-backup.yml`, which stores a daily
  dump as a 14-day workflow artifact. Restore with
  `gunzip -c bingo-*.sql.gz | psql "$DATABASE_URL"`.
- **Sleeping mid-game**: if no traffic arrives for 15 minutes the process stops and in-flight rounds
  are lost. The 5-minute monitor prevents this; keep it running.
- **Outbound email** is blocked on free Render services. This app does not send email today, so this
  only matters if you add it later.
- **Growth**: when a room regularly fills, move to the $7 Starter instance (still one instance) or a
  ~$2–3/month VPS with the existing `docker-compose.prod.yml`.

## Local development

The canonical Prisma schema now targets PostgreSQL, but local development still uses SQLite:

```bash
npm run setup     # installs, generates prisma/schema.sqlite.prisma, pushes dev.db, seeds
npm run dev
```

`npm run db:sqlite` (in `server/`) regenerates the SQLite schema from `prisma/schema.prisma`, so the
models are edited in one place only. `prisma/schema.sqlite.prisma` is generated and git-ignored.

## Schema changes

Migrations live in `server/prisma/migrations/` and every boot applies them with `prisma migrate
deploy` before seeding. To change the schema:

```bash
cd server
# edit prisma/schema.prisma
npm run db:migrate -- --name add_something   # writes the SQL; needs a Postgres DATABASE_URL
npm run db:sqlite                            # refresh the local SQLite copy
```

Commit the generated migration together with the schema change. Never edit a migration that has
already been applied. A database created before migrations existed (with `prisma db push`) must be
baselined once: `npx prisma migrate resolve --applied 20261115120000_init`, then redeploy.

To run the **production** schema locally (parity check before deploying):

```bash
cd server
DATABASE_URL='postgresql://…neon.tech/neondb?sslmode=require' npm run db:deploy
DATABASE_URL='postgresql://…' npm run seed
```
