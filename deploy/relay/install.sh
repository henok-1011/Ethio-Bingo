#!/data/data/com.termux/files/usr/bin/sh
# Ethio Bingo receipt relay installer for Termux (Android).
#
#   curl -fsSL https://raw.githubusercontent.com/henok-1011/Ethio-Bingo/main/deploy/relay/install.sh -o i.sh && sh i.sh
#
# Asks for the server address and relay key, installs Node.js, downloads the
# relay, sets it to start at boot (Termux:Boot), checks the key with the
# server and starts it. Safe to run again to change the address or key.
set -e

REPO_RAW="https://raw.githubusercontent.com/henok-1011/Ethio-Bingo/main/deploy/relay"
BOOT_SCRIPT="$HOME/.termux/boot/start-relay.sh"

echo ""
echo "=== Ethio Bingo receipt relay setup ==="
echo ""

SERVER="${1:-}"
KEY="${2:-}"
if [ -z "$SERVER" ]; then
  printf "Server address (starts with https://): "
  read -r SERVER
fi
if [ -z "$KEY" ]; then
  printf "Relay key: "
  read -r KEY
fi
SERVER=$(printf '%s' "$SERVER" | tr -d ' \r\n')
KEY=$(printf '%s' "$KEY" | tr -d ' \r\n')

case "$SERVER" in
  https://*) ;;
  *) echo "The server address must start with https://"; exit 1 ;;
esac
# Keep only the base address. Remove paths such as /admin and trailing slashes.
SERVER_HOST="${SERVER#https://}"
SERVER_HOST="${SERVER_HOST%%[/?#]*}"
if [ -z "$SERVER_HOST" ]; then
  echo "The server address is not valid."
  exit 1
fi
SERVER="https://$SERVER_HOST"
if [ "${#KEY}" -lt 24 ]; then
  echo "The relay key looks too short. Copy the whole key and run this again."
  exit 1
fi
echo "Server address: $SERVER"

echo ""
if node --version >/dev/null 2>&1; then
  echo "1/4 Node.js $(node --version) is already installed."
else
  echo "1/4 Installing Node.js (this can take a few minutes)..."
  export DEBIAN_FRONTEND=noninteractive
  # Finish a package step that was stopped before.
  dpkg --configure -a </dev/null || true
  # Do not wait forever on a question: read from /dev/null and force config defaults.
  APT_OPTS="-y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Acquire::Retries=3 -o Acquire::https::Timeout=30 -o Acquire::http::Timeout=30 -o DPkg::Lock::Timeout=120"
  echo "Updating the package list..."
  # shellcheck disable=SC2086
  apt-get $APT_OPTS update </dev/null || true
  # Upgrade only OpenSSL and Node.js. A full upgrade is large and slow.
  echo "Installing OpenSSL and Node.js..."
  # shellcheck disable=SC2086
  apt-get $APT_OPTS install openssl nodejs </dev/null || true
  if ! node --version >/dev/null 2>&1; then
    echo "Node.js has missing libraries. Repairing OpenSSL and Node.js..."
    # shellcheck disable=SC2086
    apt-get $APT_OPTS update </dev/null || true
    # shellcheck disable=SC2086
    apt-get $APT_OPTS install --reinstall openssl nodejs </dev/null || true
  fi
  if ! node --version >/dev/null 2>&1; then
    echo "Node.js still cannot start."
    echo "Run these commands by hand:"
    echo "  termux-change-repo    (choose another mirror if a download stops)"
    echo "  pkg update && pkg install openssl nodejs"
    echo "Then run this installer again."
    echo "If it still fails, install Termux from F-Droid (not Google Play), then run this installer again."
    exit 1
  fi
  echo "Node.js $(node --version) is ready."
fi

echo ""
echo "2/4 Downloading the relay..."
mkdir -p "$HOME/relay" "$HOME/.termux/boot"
curl -fsSL --retry 3 --connect-timeout 20 -o "$HOME/relay/relay.mjs" "$REPO_RAW/relay.mjs"

echo ""
echo "3/4 Checking the server and key..."
CHECK=$(curl -s --max-time 30 -o /dev/null -w '%{http_code} %{content_type}' -H "x-relay-key: $KEY" "$SERVER/api/relay/next?wait=1" || true)
CODE="${CHECK%% *}"
CONTENT_TYPE="${CHECK#* }"
case "$CODE" in
  204) echo "OK: the server accepted the key." ;;
  200)
    case "$CONTENT_TYPE" in
      application/json*) echo "OK: the server accepted the key." ;;
      *) echo "The server answered with a web page instead of the relay. Use the base address only, for example https://your-app.up.railway.app (no /admin)."; exit 1 ;;
    esac ;;
  401) echo "The server rejected the key. It must be exactly the RELAY_KEY set on the server."; exit 1 ;;
  404) echo "The relay is not switched on at the server yet (RELAY_KEY is missing on the server, or the update is not deployed)."; exit 1 ;;
  *) echo "Could not reach the server (answer: $CODE). Check the address and the internet connection."; exit 1 ;;
esac

cat > "$BOOT_SCRIPT" <<EOF
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
export RELAY_SERVER="$SERVER"
export RELAY_KEY="$KEY"
cd "\$HOME/relay"
while true; do
  node relay.mjs >> relay.log 2>&1
  sleep 5
done
EOF
chmod +x "$BOOT_SCRIPT"

echo ""
echo "4/4 Starting the relay..."
pkill -f start-relay.sh 2>/dev/null || true
pkill -f relay.mjs 2>/dev/null || true
: > "$HOME/relay/relay.log"
nohup sh "$BOOT_SCRIPT" >/dev/null 2>&1 &
sleep 3
tail -n 5 "$HOME/relay/relay.log" 2>/dev/null || true

echo ""
echo "Done. The relay is running and will start by itself after the phone restarts."
echo "To see what it is doing:  tail -f ~/relay/relay.log"
