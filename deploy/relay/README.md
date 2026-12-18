# Receipt relay phone

Telebirr's receipt site (`transactioninfo.ethiotelecom.et`) only answers
internet connections from Ethiopia. The game server runs abroad, so it cannot
open receipts itself. This relay runs on an Android phone in Ethiopia:

1. The phone keeps a connection open to the server and asks for receipt links.
2. When a player submits a Telebirr receipt, the phone opens it from Ethiopia
   and sends the page back.
3. The server checks the receipt and credits the player within seconds.

The phone only makes outgoing requests, so it works on any Wi-Fi or mobile
data connection. It refuses every link that is not a Telebirr receipt.

If the phone goes offline, nothing breaks: Telebirr deposits wait and are
re-checked when it comes back (after 6 hours they go to manual review), and
the admins in the alert list get a Telegram message.

## What you need

- An Android phone (Android 7 or newer), kept plugged in, on Wi-Fi with mobile
  data as a backup.
- About 15 minutes.

## 1. Set the key on the server

In the Railway dashboard → your service → **Variables**, add:

| Key | Value |
|---|---|
| `RELAY_KEY` | A long random secret, at least 24 characters. Use the same value on the phone. |

Save. The server restarts and loads the new key.

## 2. Install the apps

Install **F-Droid** from <https://f-droid.org>, then install from F-Droid:

- **Termux**
- **Termux:Boot**

Install both from F-Droid. The Google Play version of Termux is outdated, and
the two apps must come from the same store.

Open **Termux:Boot** once, so Android lets it start at boot.

## 3. Install the relay (one command)

Open **Termux**, paste this line and press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/henok-1011/Ethio-Bingo/main/deploy/relay/install.sh -o i.sh && sh i.sh
```

It asks for the server address and the relay key, installs everything, checks
the key with the server, starts the relay and sets it to start at boot. Enter
the base address only, for example `https://your-app.up.railway.app` (the
installer removes paths such as `/admin`). Then skip to step 5. Steps 3b and 4
below do the same by hand.

## 3b. Install the relay by hand

Open **Termux** and run:

```sh
pkg update -y && pkg install -y nodejs
mkdir -p ~/relay && cd ~/relay
```

Put `relay.mjs` in that folder. Either download it from the repository:

```sh
curl -fsSL -o relay.mjs https://raw.githubusercontent.com/henok-1011/Ethio-Bingo/main/deploy/relay/relay.mjs
```

or, if the repository is private, copy the file to the phone's Downloads
folder and run:

```sh
termux-setup-storage        # allow access when Android asks
cp ~/storage/downloads/relay.mjs ~/relay/
```

## 4. Create the start script

Replace the two values, then paste the whole block into Termux:

```sh
mkdir -p ~/.termux/boot
cat > ~/.termux/boot/start-relay.sh <<'EOF'
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
export RELAY_SERVER="https://YOUR-APP.up.railway.app"
export RELAY_KEY="THE-SAME-KEY-AS-ON-RENDER"
cd ~/relay
while true; do
  node relay.mjs >> relay.log 2>&1
  sleep 5
done
EOF
chmod +x ~/.termux/boot/start-relay.sh
```

## 5. Stop Android from killing it

In Android **Settings → Apps**:

- **Termux** → Battery → **Unrestricted** (or "Don't optimize").
- **Termux:Boot** → Battery → **Unrestricted**.

On Samsung, Xiaomi, Tecno, Infinix and similar phones, also turn off any
"auto-close", "sleeping apps" or "battery saver" option for Termux.

## 6. Start it and check

```sh
~/.termux/boot/start-relay.sh &
tail -f ~/relay/relay.log
```

You should see `relay started`. In the admin panel → **Deposits**, the relay
status shows **online**. From now on the relay starts by itself whenever the
phone reboots.

Leave Termux running in the background. Termux shows a notification while it
runs; that is expected.

## Troubleshooting

| Log line | Fix |
|---|---|
| `the server rejected RELAY_KEY` | The key on the phone and on the server differ. |
| `server unreachable` | The phone has no internet, or `RELAY_SERVER` is wrong. |
| `server answered with a web page` | Use the base server address only, without `/admin`. |
| `CANNOT LINK EXECUTABLE "node": library "libcrypto.so.4" not found` | Termux is out of date after its OpenSSL update. Run `pkg update && pkg upgrade && pkg install openssl nodejs`, then run the installer again. |
| `attempt 1 failed: TimeoutError` | Telebirr is slow; the server re-checks the deposit later. |
| The installer stops at a percent (for example 7%) | The Termux download is stuck. Press Ctrl+C, run `termux-change-repo`, choose another mirror, then run the installer again. Keep Termux open and the screen on. |

Clear the log if it gets large: `: > ~/relay/relay.log`
