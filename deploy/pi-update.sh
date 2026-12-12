#!/usr/bin/env bash
# Download the latest version of Wishlist and restart it. Your list and settings are kept.
#   ./deploy/pi-update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
git pull --ff-only
sudo systemctl restart wishlist
echo "Updated and restarted."
