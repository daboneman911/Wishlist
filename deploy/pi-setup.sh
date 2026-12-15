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
  # Use 3000 unless another app (Grafana, AdGuard, …) already has it.
  IN_USE=" $(ss -ltnH 2>/dev/null | awk '{print $4}' | sed 's/.*://' | sort -u | tr '\n' ' ') "
  for p in 3000 3010 3080 3333 8090 8095; do
    case "$IN_USE" in *" $p "*) continue ;; esac
    PORT=$p; break
  done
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

# Make sure it's really Wishlist answering, not another app on the same port.
is_wishlist() { curl -s "http://127.0.0.1:$PORT/manifest.webmanifest" 2>/dev/null | grep -q '"short_name": "Wishlist"'; }
for _ in $(seq 1 15); do
  is_wishlist && systemctl is-active --quiet wishlist && break
  sleep 1
done
if ! is_wishlist || ! systemctl is-active --quiet wishlist; then
  echo "Wishlist didn't start on port $PORT."
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then
    echo "Another app is already using port $PORT. Change PORT in $ENV_FILE to a free port (e.g. 3010) and run this script again."
  else
    echo "See what went wrong with:  journalctl -u wishlist -n 50"
  fi
  exit 1
fi
echo "Running on this Pi at http://localhost:$PORT"

# ---------- 4. Private HTTPS address with Tailscale ----------
# Never changes anything Tailscale already serves (e.g. Home Assistant on 443),
# and never touches the Pi's DNS settings (important when Pi-hole runs here).
if ! command -v tailscale >/dev/null 2>&1; then
  step "Installing Tailscale"
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! tailscale status >/dev/null 2>&1; then
  step "Connect this Pi to your Tailscale account: open the link below and sign in"
  # --accept-dns=false keeps the Pi's own DNS (and Pi-hole, if installed) untouched.
  tailscale up --accept-dns=false
fi

# Pick the HTTPS port: reuse the one already pointing at Wishlist, else 443 if
# nothing is served yet, else the first free port from 8443, 9443, ...
LOCAL_PORTS="$(ss -ltnH 2>/dev/null | awk '{print $4}' | sed 's/.*://' | sort -u | tr '\n' ' ')"
read -r HTTPS_PORT ALREADY <<<"$(tailscale serve status --json 2>/dev/null | APP_PORT="$PORT" LOCAL_PORTS="$LOCAL_PORTS" node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const cfg = s.trim() ? JSON.parse(s) : {};
    const app = new RegExp(`(127\\.0\\.0\\.1|localhost):${process.env.APP_PORT}/?$`);
    for (const [host, web] of Object.entries(cfg.Web || {})) {
      for (const h of Object.values(web.Handlers || {})) {
        if (app.test(h.Proxy || "")) return console.log(host.split(":").pop(), "yes");
      }
    }
    const used = new Set([...Object.keys(cfg.TCP || {}), ...process.env.LOCAL_PORTS.split(" ")]);
    if (!Object.keys(cfg.TCP || {}).length) return console.log(443, "no");
    for (const p of [8443, 9443, 7443, 6443, 5443]) if (!used.has(String(p))) return console.log(p, "no");
    console.log("none", "no");
  });')"
if [ -z "$HTTPS_PORT" ] || [ "$HTTPS_PORT" = "none" ]; then
  echo "Couldn't find a free HTTPS port for Tailscale. Your other Tailscale settings were left alone."
  exit 1
fi
if [ "$ALREADY" = "yes" ]; then
  step "Tailscale is already serving Wishlist on port $HTTPS_PORT"
else
  step "Adding a private HTTPS address on port $HTTPS_PORT (if asked, open the link to enable HTTPS for your account)"
  tailscale serve --bg --https="$HTTPS_PORT" "http://127.0.0.1:$PORT" || {
    echo "Couldn't turn on HTTPS. Enable it at https://login.tailscale.com/admin/dns (MagicDNS + HTTPS Certificates), then run this script again."
    exit 1
  }
fi
DNS_NAME="$(tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')"
URL="https://$DNS_NAME"
[ "$HTTPS_PORT" = "443" ] || URL="$URL:$HTTPS_PORT"

cat <<EOF

────────────────────────────────────────────────────────────
  ✅ Wishlist is ready

  Address:      $URL
  Access code:  $TOKEN

  On your phone:
    1. Install the Tailscale app and sign in with the same account.
    2. Open the address above and enter the access code.
  Then follow "2. Set up sharing" in the README.
────────────────────────────────────────────────────────────
EOF
