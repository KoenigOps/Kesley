#!/bin/sh
# The start inside Docker: gives the data folder to the bot's user (a folder Docker made itself belongs to root), then
# runs the bot without root rights.
set -e
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA_DIR"
  chown -R node:node "$DATA_DIR"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
