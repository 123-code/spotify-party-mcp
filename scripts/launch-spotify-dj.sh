#!/usr/bin/env bash
set -euo pipefail

CDP_PORT="${SPOTIFY_CDP_PORT:-9222}"
SPOTIFY_BIN="/Applications/Spotify.app/Contents/MacOS/Spotify"

if [ ! -x "$SPOTIFY_BIN" ]; then
  echo "Spotify Desktop not found at $SPOTIFY_BIN."
  echo "Install Spotify Desktop first, then run ./scripts/setup-mac.sh."
  exit 1
fi

if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
  echo "Spotify DevTools bridge is already running on port ${CDP_PORT}."
  exit 0
fi

if pgrep -x "Spotify" >/dev/null 2>&1; then
  echo "Spotify is running without remote debugging enabled. Restarting it with CDP on port ${CDP_PORT}..."
  osascript -e 'quit app "Spotify"' || killall Spotify || true
  sleep 2
fi

echo "Launching Spotify Desktop with --remote-debugging-port=${CDP_PORT}..."
nohup "$SPOTIFY_BIN" --remote-debugging-port="${CDP_PORT}" --remote-allow-origins="*" >/dev/null 2>&1 &

for _ in $(seq 1 25); do
  if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/list" 2>/dev/null | grep -q "xpui"; then
    echo "Spotify Desktop DJ bridge ready on http://127.0.0.1:${CDP_PORT}"
    exit 0
  fi
  sleep 0.5
done

echo "Spotify launched, waiting a little longer for UI target... check http://127.0.0.1:${CDP_PORT}/json/list"
