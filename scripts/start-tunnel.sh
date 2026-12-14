#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT="${MCP_HTTP_PORT:-3847}"
TOKEN="${MCP_AUTH_TOKEN:-$(openssl rand -hex 24)}"
MOCK_FLAG=""

if [ "${1:-}" = "--mock" ]; then
  MOCK_FLAG="--mock"
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared is not installed. Install with: brew install cloudflared"
  echo "(Or run the local HTTP server without a tunnel via: npm run start:http)"
  exit 1
fi

if [ ! -f "$PROJECT_DIR/dist/index.js" ]; then
  echo "Building spotify-party-mcp..."
  (cd "$PROJECT_DIR" && npm run build)
fi

echo "Starting spotify-party-mcp on http://127.0.0.1:${PORT}/mcp ..."
echo "Bearer token (use in Authorization header or ?token=<TOKEN>):"
echo "  ${TOKEN}"
echo ""

node "$PROJECT_DIR/dist/index.js" --http --port "$PORT" --token "$TOKEN" $MOCK_FLAG &
MCP_PID=$!
trap 'kill "$MCP_PID" 2>/dev/null || true' EXIT

sleep 1
echo "Opening temporary HTTPS Cloudflare Tunnel -> add <tunnel-url>/mcp to Claude / ChatGPT Connectors:"
cloudflared tunnel --url "http://127.0.0.1:${PORT}"
