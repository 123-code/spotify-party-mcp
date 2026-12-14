import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { SpotifyBridge } from '../bridge/interface.js';
import { createSpotifyPartyMcpServer } from './server.js';

export interface HttpMcpOptions {
  host: string;
  port: number;
  authToken?: string;
}

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function isAuthorized(req: IncomingMessage, expectedToken?: string): boolean {
  if (!expectedToken) return true;
  const auth = req.headers.authorization ?? '';
  if (auth === `Bearer ${expectedToken}`) return true;
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.searchParams.get('token') === expectedToken) return true;
  return false;
}

/**
 * Starts a universal Streamable HTTP MCP server (`/mcp`) compatible with
 * Antigravity, Claude Desktop/Web/Mobile (via tunnel), ChatGPT Web custom MCP connectors,
 * Cursor, and Gemini CLI.
 */
export async function startStreamableHttpServer(
  bridge: SpotifyBridge,
  options: HttpMcpOptions,
): Promise<{ httpServer: Server; url: string; close: () => Promise<void> }> {
  const sessions = new Map<string, SessionEntry>();

  const httpServer = createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/health' && req.method === 'GET') {
      const health = await bridge.health();
      sendJson(res, 200, {
        service: 'spotify-party-mcp',
        transport: 'streamable-http',
        endpoint: '/mcp',
        activeSessions: sessions.size,
        spotify: health,
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not found. Use /mcp for Streamable HTTP MCP or /health for status.' });
      return;
    }

    if (!isAuthorized(req, options.authToken)) {
      sendJson(res, 401, { error: 'Unauthorized. Provide Authorization: Bearer <MCP_AUTH_TOKEN>.' });
      return;
    }

    try {
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

      if (req.method === 'POST') {
        const body = await readJsonBody(req);

        if (sessionId && sessions.has(sessionId)) {
          const entry = sessions.get(sessionId)!;
          await entry.transport.handleRequest(req, res, body);
          return;
        }

        if (!sessionId && isInitializeRequest(body)) {
          const mcpServer = createSpotifyPartyMcpServer(bridge);
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId) => {
              sessions.set(newSessionId, { server: mcpServer, transport });
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              sessions.delete(transport.sessionId);
            }
            void mcpServer.close().catch(() => undefined);
          };

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }

        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: missing or unknown Mcp-Session-Id for non-initialize request.' },
          id: null,
        });
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        if (!sessionId || !sessions.has(sessionId)) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Invalid or missing Mcp-Session-Id.' },
            id: null,
          });
          return;
        }
        const entry = sessions.get(sessionId)!;
        await entry.transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : options.port;
  const url = `http://${options.host}:${actualPort}/mcp`;

  const close = async () => {
    for (const entry of sessions.values()) {
      await entry.transport.close().catch(() => undefined);
      await entry.server.close().catch(() => undefined);
    }
    sessions.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return { httpServer, url, close };
}
