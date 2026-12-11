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
SERVER="${SERVER%/}"
KEY=$(printf '%s' "$KEY" | tr -d ' \r\n')

case "$SERVER" in
  https://*) ;;
  *) echo "The server address must start with https://"; exit 1 ;;
esac
if [ "${#KEY}" -lt 24 ]; then
  echo "The relay key looks too short. Copy the whole key and run this again."
  exit 1
fi

echo ""
echo "1/4 Installing Node.js (this can take a few minutes)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get -y -o Dpkg::Options::=--force-confnew upgrade || true
apt-get -y -o Dpkg::Options::=--force-confnew install nodejs

echo ""
echo "2/4 Downloading the relay..."
mkdir -p "$HOME/relay" "$HOME/.termux/boot"
curl -fsSL -o "$HOME/relay/relay.mjs" "$REPO_RAW/relay.mjs"

echo ""
echo "3/4 Checking the server and key..."
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "x-relay-key: $KEY" "$SERVER/api/relay/next?wait=1" || true)
case "$CODE" in
  200|204) echo "OK: the server accepted the key." ;;
  401) echo "The server rejected the key. It must be exactly the RELAY_KEY set on Render."; exit 1 ;;
  404) echo "The relay is not switched on at the server yet (RELAY_KEY is missing on Render, or the update is not deployed)."; exit 1 ;;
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
nohup sh "$BOOT_SCRIPT" >/dev/null 2>&1 &
sleep 3
tail -n 3 "$HOME/relay/relay.log" 2>/dev/null || true

echo ""
echo "Done. The relay is running and will start by itself after the phone restarts."
echo "To see what it is doing:  tail -f ~/relay/relay.log"
