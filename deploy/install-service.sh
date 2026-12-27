#!/usr/bin/env bash
# Installs the bot as a systemd service for the user who runs this, from the folder it stands in.
# Usage:  bash deploy/install-service.sh            installs and starts it (asks for sudo)
#         bash deploy/install-service.sh --print    only shows the service file
# Another name than "kesley" (two bots on one machine):  SERVICE=mybot bash deploy/install-service.sh
set -euo pipefail
cd "$(dirname "$0")/.."
FOLDER="$(pwd)"
SERVICE="${SERVICE:-kesley}"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "❌ Node.js isn't installed. Take version 22."; exit 1; }
[ "$(id -u)" != 0 ] || [ "${1:-}" = "--print" ] || { echo "❌ Run this as the user the bot should run as, not as root."; exit 1; }
esc() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }
FILE="$(sed -e "s|@USER@|$(esc "$(id -un)")|g" -e "s|@FOLDER@|$(esc "$FOLDER")|g" -e "s|@NODE@|$(esc "$NODE")|g" deploy/kesley.service)"
if [ "${1:-}" = "--print" ]; then printf '%s\n' "$FILE"; exit 0; fi
[ -f .env ] || { echo "❌ There is no .env yet: cp .env.example .env, then fill it in."; exit 1; }
printf '%s\n' "$FILE" | sudo tee "/etc/systemd/system/$SERVICE.service" > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE"
sudo systemctl restart "$SERVICE" # also when it was installed before, from another folder
sleep 8
if systemctl is-active --quiet "$SERVICE"; then
  echo "✅ Installed and started. It works when the log says \"Logged in as\":  sudo journalctl -u $SERVICE -f"
else
  echo "❌ Installed, but it doesn't stay running. The log says why:  sudo journalctl -u $SERVICE -n 50"
  exit 1
fi
