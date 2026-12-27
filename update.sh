#!/usr/bin/env bash
# Updates the bot in the folder this file stands in: the newest code (with git), its packages, then a restart.
# Usage:  bash update.sh          Another service name than "kesley":  SERVICE=mybot bash update.sh
set -euo pipefail
cd "$(dirname "$0")"
SERVICE="${SERVICE:-kesley}"
if [ -d .git ]; then
  git pull --ff-only
else
  echo "ℹ️ This folder was not made with git, so nothing is fetched. Unpack the new zip over it before you run this."
fi
npm install --omit=dev --no-audit --no-fund --loglevel=error
VERSION="$(node -p "require('./package.json').version")"
if command -v systemctl > /dev/null && systemctl cat "$SERVICE" > /dev/null 2>&1; then
  sudo systemctl restart "$SERVICE"
  sleep 8
  sudo journalctl -u "$SERVICE" --since "-10 seconds" --no-pager -o cat | tail -n 8 || true
  if systemctl is-active --quiet "$SERVICE"; then
    echo "✅ Version $VERSION is started. It works when the lines above, or the log in a moment, say \"Logged in as\"."
  else
    echo "❌ Version $VERSION doesn't stay running. The lines above say why, or:  sudo journalctl -u $SERVICE -n 50"
    exit 1
  fi
else
  echo "✅ Version $VERSION is ready. There is no service called \"$SERVICE\" here: start the bot again yourself."
fi
