#!/usr/bin/env bash
set -euo pipefail

echo "=== spotify-party-mcp macOS Setup ==="

if [ ! -d "/Applications/Spotify.app" ]; then
  echo ""
  echo "Spotify Desktop is not installed yet at /Applications/Spotify.app."
  echo "Install it first from https://www.spotify.com/download/mac/ (or: brew install --cask spotify),"
  echo "sign in with Spotify Premium, open it once, and re-run this script."
  exit 1
fi

echo "Found /Applications/Spotify.app"

if ! command -v spicetify >/dev/null 2>&1; then
  echo "Installing Spicetify CLI..."
  if command -v brew >/dev/null 2>&1; then
    brew install spicetify-cli
  else
    curl -fsSL https://raw.githubusercontent.com/spicetify/cli/main/install.sh | sh
    export PATH="$HOME/.spicetify:$PATH"
  fi
fi

echo "Configuring Spicetify + enabling Spotify DevTools..."
spicetify backup apply enable-devtools || {
  echo "Running spicetify update + apply fallback..."
  spicetify apply
  spicetify enable-devtools
}

echo ""
echo "Done! Next:"
echo "  1. Start Spotify in DJ bridge mode:   ./scripts/launch-spotify-dj.sh"
echo "  2. Verify MCP server status from any AI chat using the check_spotify_status tool."
