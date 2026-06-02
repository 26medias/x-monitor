#!/usr/bin/env bash
# Start Chrome with remote debugging port + isolated profile dir.
# Run this once before `npm run login` or `npm run scrape`.
# Leave the Chrome window open while scripts run.
set -euo pipefail

PORT="${X_SCRAPER_PORT:-9222}"
PROFILE="${X_SCRAPER_PROFILE:-$HOME/.x-scraper-chrome}"

mkdir -p "$PROFILE"

exec google-chrome \
    --remote-debugging-port="$PORT" \
    --user-data-dir="$PROFILE" \
    --no-first-run \
    --no-default-browser-check \
    "$@"
