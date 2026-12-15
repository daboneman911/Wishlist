#!/usr/bin/env bash
# Download the latest version of Wishlist and restart it. Your list and settings are kept.
#   ./deploy/pi-update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
version() { node -p "require('./package.json').version" 2>/dev/null || echo unknown; }
before=$(version)
git pull --ff-only
after=$(version)
sudo systemctl restart wishlist
if [ "$before" = "$after" ]; then
  echo "Restarted. You already had the latest version ($after)."
else
  echo "Updated from version $before to $after and restarted."
fi
