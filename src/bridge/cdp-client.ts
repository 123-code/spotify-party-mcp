interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpResponse {
  id?: number;
  error?: { code: number; message: string };
  result?: {
    result?: {
      type?: string;
      value?: unknown;
      description?: string;
    };
    exceptionDetails?: {
      text?: string;
      exception?: { description?: string; value?: unknown };
    };
  };
}

export class CdpClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;

  constructor(options?: { host?: string; port?: number; timeoutMs?: number }) {
    this.host = options?.host ?? '127.0.0.1';
    this.port = options?.port ?? 9222;
    this.timeoutMs = options?.timeoutMs ?? 20_000;
  }

  get cdpPort(): number {
    return this.port;
  }

  async findSpotifyTarget(): Promise<CdpTarget> {
    const url = `http://${this.host}:${this.port}/json/list`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    } catch (err) {
      throw new Error(
        `Cannot reach Spotify DevTools at ${url}. Start Spotify Desktop with:\n` +
          `  /Applications/Spotify.app/Contents/MacOS/Spotify --remote-debugging-port=${this.port} --remote-allow-origins=*\n` +
          `(Or run ./scripts/launch-spotify-dj.sh). Underlying error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new Error(`Spotify DevTools endpoint returned HTTP ${res.status}`);
    }

    const targets = (await res.json()) as CdpTarget[];
    const spotifyPage = targets.find(
      (t) =>
        t.type === 'page' &&
        typeof t.webSocketDebuggerUrl === 'string' &&
        (/xpui\.app\.spotify\.com/i.test(t.url) || /spotify/i.test(t.url)),
    );

    if (!spotifyPage || !spotifyPage.webSocketDebuggerUrl) {
      throw new Error(
        `Connected to CDP on port ${this.port}, but no Spotify UI target (xpui.app.spotify.com) was found. ` +
          `Make sure Spotify Desktop finished loading and Spicetify devtools are enabled (spicetify enable-devtools).`,
      );
    }
    return spotifyPage;
  }

  /**
   * Evaluate an async JavaScript function body inside Spotify's `xpui` page.
   * `fnBody` receives a single argument `input` serialized safely as JSON.
   */
  async evaluate<TResult = unknown, TInput = unknown>(
    fnBody: string,
    input?: TInput,
    timeoutMs = this.timeoutMs,
  ): Promise<TResult> {
    const target = await this.findSpotifyTarget();
    const wsUrl = target.webSocketDebuggerUrl!;

    const expression = `(async (input) => {\n${fnBody}\n})(${JSON.stringify(input ?? null)})`;

    return new Promise<TResult>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // ignore close errors
        }
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new Error(`CDP evaluation timed out after ${timeoutMs}ms`)));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression,
              awaitPromise: true,
              returnByValue: true,
            },
          }),
        );
      });

      ws.addEventListener('message', (event) => {
        try {
          const payload = JSON.parse(String(event.data)) as CdpResponse;
          if (payload.id !== 1) return;

          if (payload.error) {
            finish(() => reject(new Error(`CDP protocol error (${payload.error!.code}): ${payload.error!.message}`)));
            return;
          }

          const ex = payload.result?.exceptionDetails;
          if (ex) {
            const detail = ex.exception?.description || String(ex.exception?.value ?? ex.text ?? 'Unknown JS exception');
            finish(() => reject(new Error(`Spotify client error: ${detail}`)));
            return;
          }

          finish(() => resolve(payload.result?.result?.value as TResult));
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      });

      ws.addEventListener('error', (event) => {
        finish(() =>
          reject(
            new Error(
              `WebSocket error talking to Spotify CDP (${wsUrl}). Ensure Spotify was launched with --remote-allow-origins=*. Detail: ${String((event as { message?: string }).message ?? 'connection failed')}`,
            ),
          ),
        );
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          finish(() => reject(new Error('Spotify CDP WebSocket closed before returning a result')));
        }
      });
    });
  }
}
