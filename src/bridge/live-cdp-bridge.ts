import { asCamelotCode } from '../dj/camelot.js';
import { pairKey } from '../dj/planner.js';
import type {
  HealthStatus,
  MixStats,
  NowPlayingState,
  PlaylistDetails,
  PlaylistSummary,
  SavedTransition,
  SearchTrackResult,
  TrackWithMixData,
  TransitionCandidate,
} from '../types.js';
import { CdpClient } from './cdp-client.js';
import type { SpotifyBridge } from './interface.js';

/**
 * Live Spotify Desktop bridge over Chrome DevTools Protocol (CDP).
 * All undocumented `Spicetify.Platform.*` calls are intentionally isolated here
 * so if a future Spotify Desktop update renames an internal method, only this file changes.
 */
export class LiveCdpSpotifyBridge implements SpotifyBridge {
  private readonly cdp: CdpClient;

  constructor(options?: { host?: string; port?: number }) {
    this.cdp = new CdpClient({ host: options?.host, port: options?.port });
  }

  async health(): Promise<HealthStatus> {
    try {
      const info = await this.cdp.evaluate<{
        spicetifyReady: boolean;
        mixingApiReady: boolean;
        playlistApiReady: boolean;
        playerApiReady: boolean;
      }>(`
        const sp = globalThis.Spicetify;
        const p = sp?.Platform;
        return {
          spicetifyReady: Boolean(sp && p),
          mixingApiReady: Boolean(p?.PlaylistMixingAPI && typeof p.PlaylistMixingAPI.setMixState === 'function'),
          playlistApiReady: Boolean(p?.PlaylistAPI && typeof p.PlaylistAPI.getContents === 'function'),
          playerApiReady: Boolean(p?.PlayerAPI && sp?.Player),
        };
      `);

      const ready = info.spicetifyReady && info.mixingApiReady && info.playlistApiReady;
      return {
        mode: 'live',
        connected: true,
        cdpPort: this.cdp.cdpPort,
        spicetifyReady: info.spicetifyReady,
        mixingApiReady: info.mixingApiReady,
        message: ready
          ? 'Connected to Spotify Desktop with Spicetify and native PlaylistMixingAPI ready.'
          : 'Connected to Spotify Desktop CDP, but Spicetify or PlaylistMixingAPI is not ready. Ensure Spotify Premium is active and Spicetify is applied.',
      };
    } catch (err) {
      return {
        mode: 'live',
        connected: false,
        cdpPort: this.cdp.cdpPort,
        spicetifyReady: false,
        mixingApiReady: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listPlaylists(query?: string): Promise<PlaylistSummary[]> {
    const raw = await this.cdp.evaluate<PlaylistSummary[], { query?: string }>(
      `
      const root = await Spicetify.Platform.RootlistAPI.getContents();
      const out = [];
      const walk = (entries = [], folder = '') => {
        for (const entry of entries) {
          if (entry.type === 'folder') {
            const nextFolder = folder ? folder + '/' + (entry.name || '') : (entry.name || '');
            walk(entry.items, nextFolder);
          } else if (entry.type === 'playlist' && entry.uri) {
            out.push({
              uri: entry.uri,
              name: entry.name || 'Untitled Playlist',
              canAdd: Boolean(entry.canAdd),
              folderPath: folder || undefined,
            });
          }
        }
      };
      walk(root?.items);
      const q = (input.query || '').trim().toLowerCase();
      if (!q) return out;
      return out.filter((p) => p.name.toLowerCase().includes(q));
      `,
      { query },
    );
    return raw ?? [];
  }

  async getPlaylistTracks(playlistUri: string): Promise<PlaylistDetails> {
    const raw = await this.cdp.evaluate<
      {
        uri: string;
        name: string;
        mixEnabled: boolean;
        canEdit: boolean;
        tracks: Array<{
          uri: string;
          uid: string;
          name: string;
          artists: string[];
          durationMs: number;
          bpm: number | null;
          camelotKey: string | null;
          speed: number;
        }>;
      },
      { uri: string }
    >(
      `
      const AUDIO_ATTRIBUTES_V2 = 222;
      const meta = await Spicetify.Platform.PlaylistAPI.getMetadata(input.uri);
      const contents = await Spicetify.Platform.PlaylistAPI.getContents(input.uri);
      const items = contents?.items ?? [];

      const extApi =
        Spicetify.Platform.PlaylistAPI?._metadataExtensionsAPI ??
        Spicetify.Platform.RecentsAPI?.metadataExtensionsAPI ??
        Spicetify.Platform.PlaylistMixingAPI?._metadataExtensionsAPI;

      const attrMap = new Map();
      if (extApi && typeof extApi.fetch === 'function') {
        const trackUris = [...new Set(items.map((it) => it.uri).filter((u) => typeof u === 'string' && u.startsWith('spotify:track:')))];
        for (let i = 0; i < trackUris.length; i += 100) {
          const batch = trackUris.slice(i, i + 100);
          const resp = await extApi.fetch(...batch.map((u) => [u, AUDIO_ATTRIBUTES_V2]));
          for (const u of batch) {
            const data = resp?.[u]?.[AUDIO_ATTRIBUTES_V2];
            if (data && typeof data === 'object') attrMap.set(u, data);
          }
        }
      }

      const itemSpeed = (item) => {
        const raw = item?.formatListAttributes?.['item.speed'];
        const val = raw === undefined ? NaN : parseFloat(raw);
        return Number.isFinite(val) && val > 0 ? val : 1;
      };

      const tracks = items.map((item) => {
        const attrs = attrMap.get(item.uri);
        const speed = itemSpeed(item);
        const rawBpm = typeof attrs?.bpm === 'number' && Number.isFinite(attrs.bpm) && attrs.bpm > 0 ? attrs.bpm : null;
        const duration = typeof item.duration === 'number' ? item.duration : (item.duration?.milliseconds ?? 0);
        return {
          uri: item.uri,
          uid: item.uid,
          name: item.name || 'Unknown Track',
          artists: Array.isArray(item.artists) ? item.artists.map((a) => a.name).filter(Boolean) : [],
          durationMs: duration,
          bpm: rawBpm === null ? null : Math.round(rawBpm * speed),
          camelotKey: attrs?.key?.camelotKey?.value ?? null,
          speed,
        };
      });

      const canEdit =
        typeof meta?.canAdd === 'boolean'
          ? meta.canAdd
          : typeof meta?.permissions?.canEdit === 'boolean'
            ? meta.permissions.canEdit
            : Boolean(meta?.isOwnedBySelf ?? true);

      return {
        uri: input.uri,
        name: meta?.name ?? 'Playlist',
        mixEnabled: meta?.formatListData?.attributes?.mix === 'true',
        canEdit,
        tracks,
      };
      `,
      { uri: playlistUri },
    );

    return {
      ...raw,
      tracks: raw.tracks.map((t) => ({
        ...t,
        camelotKey: asCamelotCode(t.camelotKey),
      })),
    };
  }

  async clonePlaylist(sourceUri: string, newName: string, orderedTrackUris?: string[]): Promise<string> {
    return this.cdp.evaluate<string, { sourceUri: string; newName: string; orderedTrackUris?: string[] }>(
      `
      let uris = input.orderedTrackUris;
      if (!uris) {
        const contents = await Spicetify.Platform.PlaylistAPI.getContents(input.sourceUri);
        uris = (contents?.items ?? []).map((it) => it.uri).filter(Boolean);
      }

      const created = await Spicetify.Platform.RootlistAPI.createPlaylist(input.newName, { after: input.sourceUri });
      const newUri = typeof created === 'string' ? created : created?.uri;
      if (!newUri) throw new Error('Spotify RootlistAPI.createPlaylist did not return a URI');

      for (let i = 0; i < uris.length; i += 100) {
        const batch = uris.slice(i, i + 100);
        await Spicetify.Platform.PlaylistAPI.add(newUri, batch, { after: 'end' });
      }
      if (typeof Spicetify.Platform.PlaylistAPI.resync === 'function') {
        await Spicetify.Platform.PlaylistAPI.resync(newUri).catch(() => undefined);
      }
      return newUri;
      `,
      { sourceUri, newName, orderedTrackUris },
      30_000,
    );
  }

  async reorderPlaylist(playlistUri: string, orderedTrackUids: string[]): Promise<TrackWithMixData[]> {
    await this.cdp.evaluate<void, { uri: string; targetUids: string[] }>(
      `
      const api = Spicetify.Platform.PlaylistAPI;
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const sameUids = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

      const readUids = async () => {
        const c = await api.getContents(input.uri);
        return (c?.items ?? []).map((it) => it.uid);
      };

      const readSettledUids = async () => {
        let prev = await readUids();
        for (let i = 0; i < 8; i++) {
          await delay(450);
          const cur = await readUids();
          if (sameUids(prev, cur)) return cur;
          prev = cur;
        }
        return prev;
      };

      const applyModify = async (mod) => {
        if (typeof api._playlistServiceClient?.modify === 'function') {
          const resp = await api._playlistServiceClient.modify({ uri: input.uri, request: mod });
          const status = resp?.status?.statusCode;
          if (typeof status === 'number' && (status < 200 || status > 299)) {
            throw new Error('Playlist modify failed (' + status + ')');
          }
        } else if (typeof api.applyModification === 'function') {
          await api.applyModification(input.uri, mod, true);
        } else {
          throw new Error('No compatible PlaylistAPI modification method found');
        }
      };

      const planBatchedMoves = (currentUids, targetUids) => {
        const local = [...currentUids];
        const moves = [];
        let p = 0;
        while (p < local.length) {
          if (local[p] === targetUids[p]) { p++; continue; }
          const anchor = local[p];
          const batch = [];
          let lastIdx = -1;
          for (let j = p; j < targetUids.length && batch.length < 50; j++) {
            const idx = local.indexOf(targetUids[j]);
            if (idx > p && idx > lastIdx) {
              batch.push(targetUids[j]);
              lastIdx = idx;
            } else {
              break;
            }
          }
          if (!batch.length) { p++; continue; }
          moves.push({ rows: [...batch], before: anchor });
          const set = new Set(batch);
          for (let k = local.length - 1; k >= 0; k--) {
            if (set.has(local[k])) local.splice(k, 1);
          }
          local.splice(local.indexOf(anchor), 0, ...batch);
          p += batch.length;
        }
        return moves;
      };

      for (let round = 0; round < 5; round++) {
        const cur = await readSettledUids();
        if (sameUids(cur, input.targetUids)) break;
        const moves = planBatchedMoves(cur, input.targetUids);
        for (const move of moves) {
          await applyModify({ operation: 'move', rows: move.rows, before: move.before });
        }
      }
      if (typeof api.resync === 'function') {
        await api.resync(input.uri).catch(() => undefined);
      }
      `,
      { uri: playlistUri, targetUids: orderedTrackUids },
      45_000,
    );

    const updated = await this.getPlaylistTracks(playlistUri);
    return updated.tracks;
  }

  async addTracksToPlaylist(
    playlistUri: string,
    trackUris: string[],
    insertAfterUid?: string,
  ): Promise<TrackWithMixData[]> {
    await this.cdp.evaluate<void, { uri: string; trackUris: string[]; insertAfterUid?: string }>(
      `
      const api = Spicetify.Platform.PlaylistAPI;
      if (input.insertAfterUid) {
        await api.add(input.uri, input.trackUris, { after: { uid: input.insertAfterUid } }).catch(async () => {
          await api.add(input.uri, input.trackUris, { after: 'end' });
        });
      } else {
        await api.add(input.uri, input.trackUris, { after: 'end' });
      }
      if (typeof api.resync === 'function') {
        await api.resync(input.uri).catch(() => undefined);
      }
      `,
      { uri: playlistUri, trackUris, insertAfterUid },
    );
    const updated = await this.getPlaylistTracks(playlistUri);
    return updated.tracks;
  }

  async searchTracks(query: string, limit = 8): Promise<SearchTrackResult[]> {
    const raw = await this.cdp.evaluate<
      Array<{
        uri: string;
        name: string;
        artists: string[];
        durationMs: number;
        bpm: number | null;
        camelotKey: string | null;
      }>,
      { query: string; limit: number }
    >(
      `
      const AUDIO_ATTRIBUTES_V2 = 222;
      const url = 'https://api.spotify.com/v1/search?type=track&limit=' + encodeURIComponent(String(input.limit)) + '&q=' + encodeURIComponent(input.query);
      const data = await Spicetify.CosmosAsync.get(url);
      const items = data?.tracks?.items ?? [];

      const extApi =
        Spicetify.Platform.PlaylistAPI?._metadataExtensionsAPI ??
        Spicetify.Platform.RecentsAPI?.metadataExtensionsAPI ??
        Spicetify.Platform.PlaylistMixingAPI?._metadataExtensionsAPI;

      const attrMap = new Map();
      if (extApi && typeof extApi.fetch === 'function' && items.length > 0) {
        const resp = await extApi.fetch(...items.map((it) => [it.uri, AUDIO_ATTRIBUTES_V2])).catch(() => ({}));
        for (const it of items) {
          const a = resp?.[it.uri]?.[AUDIO_ATTRIBUTES_V2];
          if (a && typeof a === 'object') attrMap.set(it.uri, a);
        }
      }

      return items.map((it) => {
        const attrs = attrMap.get(it.uri);
        const bpm = typeof attrs?.bpm === 'number' && Number.isFinite(attrs.bpm) && attrs.bpm > 0 ? Math.round(attrs.bpm) : null;
        return {
          uri: it.uri,
          name: it.name,
          artists: (it.artists ?? []).map((a) => a.name).filter(Boolean),
          durationMs: it.duration_ms ?? 0,
          bpm,
          camelotKey: attrs?.key?.camelotKey?.value ?? null,
        };
      });
      `,
      { query, limit },
    );

    return (raw ?? []).map((item) => ({
      ...item,
      camelotKey: asCamelotCode(item.camelotKey),
    }));
  }

  async setMixMode(playlistUri: string, enabled: boolean): Promise<boolean> {
    return this.cdp.evaluate<boolean, { uri: string; enabled: boolean }>(
      `
      const mixing = Spicetify.Platform.PlaylistMixingAPI;
      const playlist = Spicetify.Platform.PlaylistAPI;
      const check = async () => {
        const meta = await playlist.getMetadata(input.uri);
        const attrs = meta?.formatListData?.attributes;
        return attrs?.mix === 'true';
      };

      if ((await check()) === input.enabled) return input.enabled;
      await mixing.setMixState(input.uri, input.enabled);

      for (let i = 0; i < 10; i++) {
        if ((await check()) === input.enabled) return input.enabled;
        await playlist.resync?.(input.uri).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 450));
      }
      return check();
      `,
      { uri: playlistUri, enabled },
      25_000,
    );
  }

  async getTransitionCandidates(
    pairs: Array<{ aUri: string; bUri: string; speedA?: number; speedB?: number }>,
  ): Promise<Map<string, TransitionCandidate[]>> {
    if (pairs.length === 0) return new Map();

    const rawEntries = await this.cdp.evaluate<
      Array<[string, TransitionCandidate[]]>,
      { pairs: Array<{ aUri: string; bUri: string; speedA: number; speedB: number }> }
    >(
      `
      const client = Spicetify.Platform.PlaylistMixingAPI?._automixClient;
      if (!client || typeof client.getComputedTransitions !== 'function') {
        throw new Error('PlaylistMixingAPI._automixClient.getComputedTransitions is unavailable');
      }
      const entries = [];
      for (let i = 0; i < input.pairs.length; i += 40) {
        const batch = input.pairs.slice(i, i + 40);
        const resp = await client.getComputedTransitions({
          trackPairs: batch.map((p) => ({
            trackAUri: p.aUri,
            trackBUri: p.bUri,
            itemSpeedA: p.speedA ?? 1,
            itemSpeedB: p.speedB ?? 1,
          })),
        });
        batch.forEach((p, idx) => {
          const ranked = resp?.computedTransitions?.[idx]?.rankedTransitions ?? [];
          entries.push([p.aUri + '>' + p.bUri, ranked]);
        });
      }
      return entries;
      `,
      {
        pairs: pairs.map((p) => ({
          aUri: p.aUri,
          bUri: p.bUri,
          speedA: p.speedA ?? 1,
          speedB: p.speedB ?? 1,
        })),
      },
      45_000,
    );

    const map = new Map<string, TransitionCandidate[]>();
    for (const [k, v] of rawEntries ?? []) {
      map.set(k, v);
    }
    return map;
  }

  async saveCustomTransition(
    playlistUri: string,
    fromRow: { uri: string; uid: string; speed?: number },
    toRow: { uri: string; uid: string; speed?: number },
    candidate: TransitionCandidate,
    presetRank = 0,
  ): Promise<SavedTransition> {
    const saved = await this.cdp.evaluate<
      SavedTransition,
      {
        playlistUri: string;
        fromRow: { uri: string; uid: string; speed: number };
        toRow: { uri: string; uid: string; speed: number };
        candidate: TransitionCandidate;
        presetRank: number;
      }
    >(
      `
      const api = Spicetify.Platform.PlaylistMixingAPI;
      const speeds = { itemSpeedA: input.fromRow.speed, itemSpeedB: input.toRow.speed };
      const auto = await api.getAutoTransitionForTrackPair(input.fromRow.uri, input.toRow.uri, speeds).catch(() => null);
      const stored = await api
        .getCustomTransitionForTrackPair(input.playlistUri, input.fromRow.uri, input.toRow.uri, {
          trackAUid: input.fromRow.uid,
          ...speeds,
        })
        .catch(() => null);

      const presets = input.candidate.rankedPresets ?? [];
      const chosenPreset =
        presets[Math.min(Math.max(0, input.presetRank), Math.max(0, presets.length - 1))]?.preset ??
        presets[0]?.preset ??
        auto?.preset;

      const transition = {
        ...auto,
        preset: chosenPreset,
        overlap: {
          ...auto?.overlap,
          ...input.candidate.overlap,
          trackARowId: input.fromRow.uid,
          trackBRowId: input.toRow.uid,
          ...speeds,
        },
        isOverlapOverride: true,
        isPresetIdOverride: true,
      };

      const previousTransition = stored?.overlap
        ? { type: 'userDefined', transition: stored }
        : auto
          ? { type: 'auto', transition: auto }
          : undefined;

      await api.setTransitionForTrack(input.playlistUri, input.fromRow.uid, transition, { previousTransition });

      return {
        fromTrackUri: input.fromRow.uri,
        fromTrackUid: input.fromRow.uid,
        toTrackUri: input.toRow.uri,
        toTrackUid: input.toRow.uid,
        overlap: transition.overlap,
        preset: chosenPreset,
        isCustom: true,
      };
      `,
      {
        playlistUri,
        fromRow: { uri: fromRow.uri, uid: fromRow.uid, speed: fromRow.speed ?? 1 },
        toRow: { uri: toRow.uri, uid: toRow.uid, speed: toRow.speed ?? 1 },
        candidate,
        presetRank,
      },
    );

    return saved;
  }

  async resetTransition(playlistUri: string, fromRow: { uri: string; uid: string }): Promise<void> {
    await this.cdp.evaluate<void, { playlistUri: string; uid: string }>(
      `
      await Spicetify.Platform.PlaylistMixingAPI.setTransitionForTrack(input.playlistUri, input.uid, undefined);
      `,
      { playlistUri, uid: fromRow.uid },
    );
  }

  async getMixStats(playlistUri: string): Promise<MixStats> {
    return this.cdp.evaluate<MixStats, { uri: string }>(
      `
      const api = Spicetify.Platform.PlaylistMixingAPI;
      const contents = await Spicetify.Platform.PlaylistAPI.getContents(input.uri);
      const items = contents?.items ?? [];

      const itemSpeed = (item) => {
        const raw = item?.formatListAttributes?.['item.speed'];
        const val = raw === undefined ? NaN : parseFloat(raw);
        return Number.isFinite(val) && val > 0 ? val : 1;
      };
      const durationOf = (item) =>
        (typeof item.duration === 'number' ? item.duration : item.duration?.milliseconds) ?? 0;

      const pairs = items.slice(0, -1).map((a, i) => ({ a, b: items[i + 1] }));
      const lookups = [];

      for (let i = 0; i < pairs.length; i += 20) {
        const batch = pairs.slice(i, i + 20);
        const batchRes = await Promise.all(
          batch.map(async ({ a, b }) => {
            const speeds = { itemSpeedA: itemSpeed(a), itemSpeedB: itemSpeed(b) };
            const custom = await api
              .getCustomTransitionForTrackPair(input.uri, a.uri, b.uri, { trackAUid: a.uid, ...speeds })
              .catch(() => null);
            if (custom?.overlap) return { overlap: custom.overlap, custom: true };
            const auto = await api.getAutoTransitionForTrackPair(a.uri, b.uri, speeds).catch(() => null);
            return { overlap: auto?.overlap ?? null, custom: false };
          }),
        );
        lookups.push(...batchRes);
      }

      const stats = {
        rawMs: 0,
        mixedMs: 0,
        introsSkippedMs: 0,
        outrosSkippedMs: 0,
        overlapMs: 0,
        transitions: lookups.length,
        customTransitions: lookups.filter((l) => l.custom).length,
      };

      let entry = 0;
      items.forEach((item, i) => {
        const len = durationOf(item);
        const overlap = lookups[i]?.overlap;
        const exit = overlap?.startAMs ?? len;
        const fade = overlap ? (overlap.durationMs ?? 0) : 0;

        stats.rawMs += len;
        stats.mixedMs += Math.max(0, exit - entry);
        stats.introsSkippedMs += entry;
        stats.outrosSkippedMs += Math.max(0, len - exit - fade);
        stats.overlapMs += fade;

        entry = overlap?.startBMs ?? 0;
      });

      return stats;
      `,
      { uri: playlistUri },
      30_000,
    );
  }

  async playPlaylist(playlistUri: string, startTrackUid?: string): Promise<NowPlayingState> {
    await this.cdp.evaluate<void, { uri: string; startTrackUid?: string }>(
      `
      const opts = input.startTrackUid ? { skipTo: { uid: input.startTrackUid } } : {};
      await Spicetify.Platform.PlayerAPI.play({ uri: input.uri }, {}, opts);
      await new Promise((r) => setTimeout(r, 350));
      `,
      { uri: playlistUri, startTrackUid },
    );
    return this.getNowPlaying();
  }

  async playbackControl(
    action: 'play' | 'pause' | 'next' | 'previous' | 'seek',
    positionMs?: number,
  ): Promise<NowPlayingState> {
    await this.cdp.evaluate<void, { action: string; positionMs?: number }>(
      `
      const player = Spicetify.Player;
      switch (input.action) {
        case 'play': player.play(); break;
        case 'pause': player.pause(); break;
        case 'next': player.next(); break;
        case 'previous': player.back(); break;
        case 'seek':
          if (typeof input.positionMs === 'number') player.seek(input.positionMs);
          break;
      }
      await new Promise((r) => setTimeout(r, 250));
      `,
      { action, positionMs },
    );
    return this.getNowPlaying();
  }

  async getNowPlaying(): Promise<NowPlayingState> {
    return this.cdp.evaluate<NowPlayingState>(`
      const data = Spicetify.Player?.data;
      const item = data?.item;
      const positionMs = Spicetify.Player?.getProgress?.() ?? data?.positionAsOfTimestamp ?? 0;
      const durationMs = Spicetify.Player?.getDuration?.() ?? item?.duration?.milliseconds ?? 0;
      const contextUri = data?.context?.uri ?? null;
      const next = data?.nextItems?.[0] ?? null;

      return {
        isPlaying: Boolean(Spicetify.Player?.isPlaying?.() ?? !data?.isPaused),
        contextUri,
        trackUri: item?.uri ?? null,
        trackUid: item?.uid ?? null,
        trackName: item?.name ?? null,
        artists: Array.isArray(item?.artists) ? item.artists.map((a) => a.name).filter(Boolean) : [],
        positionMs,
        durationMs,
        remainingMs: Math.max(0, durationMs - positionMs),
        currentIndex: typeof data?.index?.itemIndex === 'number' ? data.index.itemIndex : null,
        nextTrack: next
          ? {
              uri: next.uri,
              uid: next.uid ?? '',
              name: next.name ?? 'Unknown',
              artists: Array.isArray(next.artists) ? next.artists.map((a) => a.name).filter(Boolean) : [],
            }
          : null,
      };
    `);
  }
}

export { pairKey };
