#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { SpotifyBridge } from './bridge/interface.js';
import { LiveCdpSpotifyBridge } from './bridge/live-cdp-bridge.js';
import { MockSpotifyBridge } from './bridge/mock-bridge.js';
import { startStreamableHttpServer } from './mcp/http-transport.js';
import { createSpotifyPartyMcpServer } from './mcp/server.js';

interface CliConfig {
  transport: 'stdio' | 'http';
  mock: boolean;
  cdpHost: string;
  cdpPort: number;
  httpHost: string;
  httpPort: number;
  authToken?: string;
}

function parseArgs(argv: string[]): CliConfig {
  const cfg: CliConfig = {
    transport: 'stdio',
    mock: process.env.SPOTIFY_PARTY_MOCK === '1' || process.env.SPOTIFY_PARTY_MOCK === 'true',
    cdpHost: process.env.SPOTIFY_CDP_HOST ?? '127.0.0.1',
    cdpPort: Number(process.env.SPOTIFY_CDP_PORT ?? 9222),
    httpHost: process.env.MCP_HTTP_HOST ?? '127.0.0.1',
    httpPort: Number(process.env.MCP_HTTP_PORT ?? 3847),
    authToken: process.env.MCP_AUTH_TOKEN,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--http') cfg.transport = 'http';
    else if (arg === '--stdio') cfg.transport = 'stdio';
    else if (arg === '--mock') cfg.mock = true;
    else if (arg === '--cdp-port' && argv[i + 1]) cfg.cdpPort = Number(argv[++i]);
    else if (arg === '--cdp-host' && argv[i + 1]) cfg.cdpHost = argv[++i];
    else if (arg === '--port' && argv[i + 1]) cfg.httpPort = Number(argv[++i]);
    else if (arg === '--host' && argv[i + 1]) cfg.httpHost = argv[++i];
    else if (arg === '--token' && argv[i + 1]) cfg.authToken = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.error(`spotify-party-mcp — Universal MCP Server for Spotify's Native Mix Transitions

Usage:
  spotify-party-mcp [options]

Options:
  --stdio             Run over stdio transport (default; best for Antigravity, Claude Desktop, Cursor)
  --http              Run over Streamable HTTP (/mcp) (best for remote/web/mobile AI chats + tunnels)
  --mock              Use the built-in stateful mock Spotify engine (great for testing before installing Spotify)
  --port <n>          HTTP port (default: 3847, env: MCP_HTTP_PORT)
  --host <addr>       HTTP bind address (default: 127.0.0.1, env: MCP_HTTP_HOST)
  --token <secret>    Bearer token protecting /mcp in HTTP mode (env: MCP_AUTH_TOKEN)
  --cdp-port <n>      Spotify Desktop CDP port (default: 9222, env: SPOTIFY_CDP_PORT)
  --cdp-host <addr>   Spotify Desktop CDP host (default: 127.0.0.1, env: SPOTIFY_CDP_HOST)
`);
      process.exit(0);
    }
  }
  return cfg;
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const bridge: SpotifyBridge = cfg.mock
    ? new MockSpotifyBridge()
    : new LiveCdpSpotifyBridge({ host: cfg.cdpHost, port: cfg.cdpPort });

  if (cfg.transport === 'http') {
    const { url, close } = await startStreamableHttpServer(bridge, {
      host: cfg.httpHost,
      port: cfg.httpPort,
      authToken: cfg.authToken,
    });

    console.error(
      `[spotify-party-mcp] Streamable HTTP listening on ${url} (mode=${cfg.mock ? 'mock' : `live-cdp:${cfg.cdpPort}`}, auth=${cfg.authToken ? 'bearer-token' : 'open-local'})`,
    );

    const shutdown = () => {
      void close().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  const server = createSpotifyPartyMcpServer(bridge);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[spotify-party-mcp] stdio ready (mode=${cfg.mock ? 'mock' : `live-cdp:${cfg.cdpPort}`})`,
  );
}

main().catch((err) => {
  console.error('[spotify-party-mcp] Fatal error:', err);
  process.exit(1);
});
