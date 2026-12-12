#!/usr/bin/env bash
# One-step setup for Raspberry Pi (Raspberry Pi OS / Debian).
# Installs Node.js 22 if needed, creates your access code, runs Wishlist as a
# background service that starts on boot, and gives it a private HTTPS address
# with Tailscale.
#
#   sudo ./deploy/pi-setup.sh
#
# Safe to run again: it keeps your existing access code and data.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run with sudo:  sudo ./deploy/pi-setup.sh"
  exit 1
fi

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUN_USER="${SUDO_USER:-pi}"
PORT=3000
step() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }

# ---------- 1. Node.js ----------
node_ok() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'
}
if node_ok; then
  step "Node.js $(node --version) is already installed"
else
  if [ "$(uname -m)" = "armv6l" ]; then
    echo "This Pi (Pi 1 / Pi Zero W, 32-bit ARMv6) can't run Node.js 22. A Pi 3, 4, 5 or Zero 2 W is needed."
    exit 1
  fi
  step "Installing Node.js 22"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
  node_ok || { echo "Node.js install failed."; exit 1; }
  echo "Installed Node.js $(node --version)"
fi
NODE_BIN="$(command -v node)"

# ---------- 2. Settings + access code ----------
ENV_FILE="$APP_DIR/.env"
if [ -f "$ENV_FILE" ]; then
  step "Keeping existing settings in .env"
else
  step "Creating settings and a new access code"
  TOKEN="$(node -e 'console.log(require("crypto").randomBytes(9).toString("base64url"))')"
  cat > "$ENV_FILE" <<EOF
# Access code for the app and the iPhone share shortcut.
WISHLIST_TOKEN=$TOKEN
# How often (hours) prices are re-checked.
REFRESH_HOURS=6
# Optional push notifications, e.g. https://ntfy.sh/your-secret-topic
NOTIFY_URL=
PORT=$PORT
DB_FILE=$APP_DIR/data/wishlist.db
EOF
fi
mkdir -p "$APP_DIR/data"
chown -R "$RUN_USER": "$APP_DIR/data" "$ENV_FILE"
chmod 600 "$ENV_FILE"
PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2 || true)"; PORT="${PORT:-3000}"
TOKEN="$(grep -E '^WISHLIST_TOKEN=' "$ENV_FILE" | cut -d= -f2-)"

# ---------- 3. Background service ----------
step "Setting Wishlist to run in the background and start on boot"
cat > /etc/systemd/system/wishlist.service <<EOF
[Unit]
Description=Wishlist
After=network-online.target
Wants=network-online.target

[Service]
User=$RUN_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN --disable-warning=ExperimentalWarning index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable wishlist >/dev/null 2>&1
systemctl restart wishlist

for _ in $(seq 1 15); do
  curl -s -o /dev/null "http://localhost:$PORT/" && break
  sleep 1
done
if ! curl -s -o /dev/null "http://localhost:$PORT/"; then
  echo "The app didn't start. See what went wrong with:  journalctl -u wishlist -n 50"
  exit 1
fi
echo "Running on this Pi at http://localhost:$PORT"

# ---------- 4. Private HTTPS address with Tailscale ----------
if ! command -v tailscale >/dev/null 2>&1; then
  step "Installing Tailscale"
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! tailscale status >/dev/null 2>&1; then
  step "Connect this Pi to your Tailscale account: open the link below and sign in"
  tailscale up
fi
step "Turning on the HTTPS address (if asked, open the link to enable HTTPS for your account)"
tailscale serve --bg "$PORT" || {
  echo "Couldn't turn on HTTPS. Enable it at https://login.tailscale.com/admin/dns (MagicDNS + HTTPS Certificates), then run this script again."
  exit 1
}
DNS_NAME="$(tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')"

cat <<EOF

────────────────────────────────────────────────────────────
  ✅ Wishlist is ready

  Address:      https://$DNS_NAME
  Access code:  $TOKEN

  On your phone:
    1. Install the Tailscale app and sign in with the same account.
    2. Open the address above and enter the access code.
  Then follow "2. Set up sharing" in the README.
────────────────────────────────────────────────────────────
EOF
