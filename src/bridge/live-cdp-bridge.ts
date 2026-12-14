import { asCamelotCode } from '../dj/camelot.js';
import { labelForPresetId, pairKey } from '../dj/planner.js';
import type {
  DjEffectName,
  FxAutopilotIntensity,
  HealthStatus,
  MixStats,
  NowPlayingState,
  PartyFxStatus,
  PlaylistDetails,
  PlaylistSummary,
  SavedTransition,
  SearchTrackResult,
  TrackWithMixData,
  TransitionCandidate,
} from '../types.js';
import { CdpClient } from './cdp-client.js';
import type { SpotifyBridge } from './interface.js';

const RESOLVE_SPOTIFY_RUNTIME_SNIPPET = `
const getSpotifyRuntime = () => {
  const sp = globalThis.Spicetify;
  if (sp?.Platform?.PlaylistAPI && sp?.Platform?.PlaylistMixingAPI && sp?.Platform?.RootlistAPI) {
    return {
      mode: 'spicetify',
      platform: sp.Platform,
      PlaylistAPI: sp.Platform.PlaylistAPI,
      PlaylistMixingAPI: sp.Platform.PlaylistMixingAPI,
      RootlistAPI: sp.Platform.RootlistAPI,
      PlayerAPI: sp.Platform.PlayerAPI,
      PlaybackAPI: sp.Platform.PlaybackAPI ?? null,
      EqualizerAPI: sp.Platform.EqualizerAPI ?? null,
      MetadataExtensions:
        sp.Platform.PlaylistAPI?._metadataExtensionsAPI ??
        sp.Platform.RecentsAPI?.metadataExtensionsAPI ??
        sp.Platform.PlaylistMixingAPI?._metadataExtensionsAPI ??
        null,
      CosmosAsync: sp.CosmosAsync ?? null,
      LegacyPlayer: sp.Player ?? null,
    };
  }

  let platform = globalThis.__spotifyPartyPlatform;
  if (!platform || typeof platform.getRegistry !== 'function') {
    const root = document.getElementById('main') || document.body.firstElementChild;
    const fk = root ? Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber')) : null;
    if (!root || !fk) {
      throw new Error('Could not locate Spotify React root container (#main). Make sure Spotify Desktop has finished loading.');
    }
    const visited = new Set();
    const queue = [root[fk]];
    let steps = 0;
    while (queue.length && steps < 8000) {
      steps++;
      const node = queue.shift();
      if (!node || typeof node !== 'object' || visited.has(node)) continue;
      visited.add(node);
      const val = node.memoizedProps?.value;
      if (val && typeof val === 'object' && typeof val.getRegistry === 'function' && typeof val.getSession === 'function') {
        platform = val;
        globalThis.__spotifyPartyPlatform = platform;
        break;
      }
      if (node.current) queue.push(node.current);
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
    }
  }

  if (!platform) {
    throw new Error('Spotify Platform context not found in React tree. Ensure you are signed into Spotify Desktop.');
  }

  const registry = platform.getRegistry();
  const resolveService = (name) => {
    const map = registry?._map;
    if (!map || typeof map.entries !== 'function') return null;
    for (const [sym, entry] of map.entries()) {
      if (sym?.description === name && entry?.instance) return entry.instance;
    }
    return null;
  };

  const PlaylistAPI = resolveService('PlaylistAPI');
  const PlaylistMixingAPI = resolveService('PlaylistMixingAPI');
  const RootlistAPI = resolveService('RootlistAPI');
  const PlayerAPI = resolveService('PlayerAPI');
  const PlaybackAPI = resolveService('PlaybackAPI');
  const EqualizerAPI = platform.getEqualizerAPI?.() ?? resolveService('EqualizerAPI');
  const MetadataExtensions =
    resolveService('MetadataExtensions') ??
    PlaylistAPI?._metadataExtensionsAPI ??
    PlaylistMixingAPI?._metadataExtensionsAPI ??
    null;

  return {
    mode: 'stock-cdp',
    platform,
    PlaylistAPI,
    PlaylistMixingAPI,
    RootlistAPI,
    PlayerAPI,
    PlaybackAPI,
    EqualizerAPI,
    MetadataExtensions,
    CosmosAsync: null,
    LegacyPlayer: null,
  };
};
`;

/**
 * In-client Beat-Synced Mid-Song DJ FX Engine installed onto `globalThis.__spotifyPartyFx`.
 * Runs directly inside Spotify's Chromium process for 0-1ms atomic 6-band DSP EQ sweeps
 * and rhythmic beat-gated volume envelopes, while yielding cleanly around native transitions.
 */
const ENSURE_PARTY_FX_ENGINE_SNIPPET = `
${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
const ensurePartyFxEngine = async () => {
  const rt = getSpotifyRuntime();
  if (globalThis.__spotifyPartyFx && globalThis.__spotifyPartyFx.version === 2) {
    return globalThis.__spotifyPartyFx;
  }
  // Clean up any older engine timer
  if (globalThis.__spotifyPartyFx?.stopAll) {
    await globalThis.__spotifyPartyFx.stopAll().catch(() => undefined);
  }

  const eq = rt.EqualizerAPI;
  const playback = rt.PlaybackAPI;
  const player = rt.PlayerAPI;
  const metaExt = rt.MetadataExtensions;
  const mixing = rt.PlaylistMixingAPI;
  const playlistApi = rt.PlaylistAPI;

  if (!eq || !playback || !player) {
    throw new Error('EqualizerAPI / PlaybackAPI / PlayerAPI unavailable in Spotify runtime');
  }

  const CLUB_CURVE = [5.0, 3.5, -1.5, 0.5, 2.5, 4.0];
  const FLAT_CURVE = [0, 0, 0, 0, 0, 0];

  const initialVol = await playback.getVolume().catch(() => 1);

  const fx = {
    version: 2,
    autopilotEnabled: false,
    intensity: 'off',
    clubBoostEnabled: false,
    activeEffect: null,
    effectAbortToken: 0,
    autopilotTimer: null,
    bpmCache: new Map(),
    transitionExitCache: new Map(),
    currentBpm: null,
    effectsTriggeredCount: 0,
    cycleIndex: 0,
    lastTriggerMs: 0,
    lastEffect: null,
    baseVolume: typeof initialVol === 'number' && initialVol > 0.15 ? initialVol : 1,
    eqBandsDb: { '60Hz': 0, '150Hz': 0, '400Hz': 0, '1kHz': 0, '2.4kHz': 0, '15kHz': 0 },
  };

  const clampDb = (v) => Math.max(-12, Math.min(12, Number(v.toFixed(2))));
  const lerp = (a, b, t) => a + (b - a) * t;
  const lerpCurve = (c1, c2, t) => c1.map((v, i) => lerp(v, c2[i], t));

  const setEqCurve = async (bands, enabled = true) => {
    const [g60, g150, g400, g1k, g2k4, g15k] = bands.map(clampDb);
    const toRaw = (db) => ({ number: BigInt(Math.round((db / 12) * 0x7fffffff)) });
    await eq.prefs.set({
      entries: {
        'audio.equalizer_v2': { bool: Boolean(enabled) },
        'audio.equalizer.low_shelf_gain_v2': toRaw(g60),
        'audio.equalizer.low_peak_gain_v2': toRaw(g150),
        'audio.equalizer.low_mid_peak_gain_v2': toRaw(g400),
        'audio.equalizer.high_mid_peak_gain_v2': toRaw(g1k),
        'audio.equalizer.high_peak_gain_v2': toRaw(g2k4),
        'audio.equalizer.high_shelf_gain_v2': toRaw(g15k),
      },
    });
    if (Array.isArray(eq.filters)) {
      const vals = [g60, g150, g400, g1k, g2k4, g15k];
      eq.filters.forEach((f, idx) => { if (f && idx < 6) f.gain = vals[idx]; });
    }
    fx.eqBandsDb = { '60Hz': g60, '150Hz': g150, '400Hz': g400, '1kHz': g1k, '2.4kHz': g2k4, '15kHz': g15k };
  };

  const setVolRatio = async (ratio) => {
    const v = Math.max(0.05, Math.min(1, fx.baseVolume * ratio));
    await playback.setVolume(v).catch(() => undefined);
  };

  const restoreRestingAudio = async () => {
    await setVolRatio(1);
    if (fx.clubBoostEnabled) {
      await setEqCurve(CLUB_CURVE, true);
    } else {
      await setEqCurve(FLAT_CURVE, false);
    }
  };

  const getActiveState = () => {
    const s = player.getState?.();
    if (!s?.item) return null;
    const elapsed = s.isPaused ? 0 : Math.max(0, Date.now() - (s.timestamp ?? Date.now()));
    const posMs = (s.positionAsOfTimestamp ?? 0) + elapsed;
    const durMs = typeof s.duration === 'number' ? s.duration : (s.item?.duration?.milliseconds ?? 200000);
    return {
      isPaused: Boolean(s.isPaused),
      contextUri: s.context?.uri ?? null,
      trackUri: s.item.uri,
      trackUid: s.item.uid ?? null,
      trackName: s.item.name ?? null,
      posMs,
      durMs,
    };
  };

  const getTrackBpm = async (trackUri) => {
    if (!trackUri) return 105;
    if (fx.bpmCache.has(trackUri)) return fx.bpmCache.get(trackUri);
    try {
      const resp = await metaExt?.fetch?.([trackUri, 222]);
      const bpm = resp?.[trackUri]?.[222]?.bpm;
      if (typeof bpm === 'number' && bpm > 40 && bpm < 220) {
        const rounded = Math.round(bpm);
        fx.bpmCache.set(trackUri, rounded);
        return rounded;
      }
    } catch {}
    return 105;
  };

  fx.cachePlaylistExits = async (playlistUri) => {
    if (!playlistUri || !playlistUri.startsWith('spotify:playlist:')) return;
    try {
      const contents = await playlistApi.getContents(playlistUri, { offset: 0, limit: 200 });
      const items = contents?.items ?? [];
      for (let i = 0; i < items.length - 1; i++) {
        const a = items[i], b = items[i + 1];
        const custom = await mixing.getCustomTransitionForTrackPair(playlistUri, a.uri, b.uri, {
          trackAUid: a.uid, itemSpeedA: 1, itemSpeedB: 1,
        }).catch(() => null);
        const startAMs = custom?.overlap?.startAMs;
        if (typeof startAMs === 'number' && a.uid) {
          fx.transitionExitCache.set(a.uid, startAMs);
        }
      }
    } catch {}
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  fx.runEffect = async (effectName, requestedBars) => {
    if (effectName === 'reset_clean') {
      await fx.stopAll();
      return fx.getStatus();
    }
    if (effectName === 'club_boost') {
      fx.effectAbortToken++;
      fx.activeEffect = null;
      fx.clubBoostEnabled = true;
      await restoreRestingAudio();
      return fx.getStatus();
    }

    const token = ++fx.effectAbortToken;
    const st = getActiveState();
    const bpm = await getTrackBpm(st?.trackUri);
    fx.currentBpm = bpm;
    const beatMs = Math.max(260, Math.min(900, 60000 / bpm));

    // Refresh base volume if no effect was actively dipping volume
    if (!fx.activeEffect) {
      const curVol = await playback.getVolume().catch(() => fx.baseVolume);
      if (typeof curVol === 'number' && curVol > 0.25) fx.baseVolume = curVol;
    }

    fx.activeEffect = effectName;
    fx.effectsTriggeredCount++;
    fx.lastTriggerMs = Date.now();
    fx.lastEffect = {
      name: effectName,
      trackName: st?.trackName ?? null,
      atIso: new Date().toISOString(),
    };

    const restCurve = fx.clubBoostEnabled ? CLUB_CURVE : FLAT_CURVE;

    (async () => {
      try {
        if (effectName === 'bass_drop') {
          // 2 bars high-pass tension riser + pre-drop hush -> 2 bars massive sub-bass slam!
          const buildBeats = Math.max(4, ((requestedBars ?? 4) * 4) / 2);
          const buildMs = buildBeats * beatMs;
          const stepMs = 45;
          const steps = Math.max(8, Math.round(buildMs / stepMs));
          const highPassTarget = [-12, -12, -5.5, 2.5, 7.5, 10.0];

          for (let i = 0; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const t = i / steps;
            await setEqCurve(lerpCurve(restCurve, highPassTarget, Math.pow(t, 0.8)), true);
            if (t > 0.78) {
              // Dramatic pre-drop tension dip right before the slam
              const dipT = (t - 0.78) / 0.22;
              await setVolRatio(1 - dipT * 0.58);
            }
            await sleep(stepMs);
          }

          if (fx.effectAbortToken !== token) return;
          // BOOM: THE DROP!
          const slamCurve = [11.0, 8.5, -2.5, 1.0, 4.0, 5.5];
          await Promise.all([setVolRatio(1), setEqCurve(slamCurve, true)]);

          const holdBeats = Math.max(4, buildBeats);
          const holdSteps = Math.max(8, Math.round((holdBeats * beatMs) / 60));
          for (let i = 0; i <= holdSteps; i++) {
            if (fx.effectAbortToken !== token) return;
            const t = i / holdSteps;
            // Hold full chest-rattling slam for first 60%, then glide back to Club PA
            if (t > 0.6) {
              await setEqCurve(lerpCurve(slamCurve, restCurve, (t - 0.6) / 0.4), true);
            }
            await sleep(60);
          }
        } else if (effectName === 'filter_sweep') {
          // Underwater club-door muffle -> resonant mid sweep -> bright air open!
          const totalBeats = (requestedBars ?? 2) * 4;
          const totalMs = totalBeats * beatMs;
          const stepMs = 40;
          const steps = Math.max(12, Math.round(totalMs / stepMs));
          const underwater = [6.5, 4.5, -3.5, -11.5, -12.0, -12.0];
          const midResonance = [2.0, 1.5, 6.0, 9.0, 5.0, -5.0];
          const airCrest = [7.5, 5.0, -1.5, 2.0, 6.5, 9.5];

          for (let i = 0; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const t = i / steps;
            let curve;
            if (t < 0.45) curve = lerpCurve(underwater, midResonance, t / 0.45);
            else if (t < 0.85) curve = lerpCurve(midResonance, airCrest, (t - 0.45) / 0.4);
            else curve = lerpCurve(airCrest, restCurve, (t - 0.85) / 0.15);
            await setEqCurve(curve, true);
            await sleep(stepMs);
          }
        } else if (effectName === 'telephone_megaphone') {
          // Reggaeton hype-MC vocal megaphone isolator -> sub-bass slam back in!
          const totalBeats = (requestedBars ?? 2) * 4;
          const megaBeats = Math.max(3, totalBeats - 2);
          const megaphone = [-12.0, -11.0, -1.5, 10.5, 9.0, -11.0];
          await setEqCurve(megaphone, true);
          const waitSteps = Math.round((megaBeats * beatMs) / 60);
          for (let i = 0; i < waitSteps; i++) {
            if (fx.effectAbortToken !== token) return;
            await sleep(60);
          }
          if (fx.effectAbortToken !== token) return;
          // Slam bass back in for last 2 beats
          await setEqCurve([10.0, 7.5, -2.0, 1.5, 3.5, 5.0], true);
          await sleep(Math.round(2 * beatMs));
        } else if (effectName === 'beat_gate') {
          // Beat-locked rhythmic chopper gate (1/2 beat chops accelerating to 1/4 beat roll -> drop!)
          const totalBeats = (requestedBars ?? 1) * 4;
          await setEqCurve([3.5, 2.5, -2.0, 2.5, 6.0, 7.0], true);
          const mainBeats = Math.max(2, totalBeats - 1);
          const halfBeat = beatMs / 2;
          for (let b = 0; b < mainBeats; b++) {
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(1.0);
            await sleep(halfBeat * 0.52);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.16);
            await sleep(halfBeat * 0.48);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.95);
            await sleep(halfBeat * 0.52);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.16);
            await sleep(halfBeat * 0.48);
          }
          // Final beat 1/4-note snare-roll stutter!
          const qtr = beatMs / 4;
          for (let q = 0; q < 4; q++) {
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(1.0);
            await sleep(qtr * 0.5);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.14);
            await sleep(qtr * 0.5);
          }
          if (fx.effectAbortToken !== token) return;
          // Slam back on the downbeat!
          await Promise.all([setVolRatio(1.0), setEqCurve([9.5, 7.0, -2.0, 1.0, 3.5, 5.0], true)]);
          await sleep(beatMs * 2);
        } else if (effectName === 'pump_bounce') {
          // Heavy sidechain club bounce locked to every beat!
          const totalBeats = (requestedBars ?? 2) * 4;
          for (let b = 0; b < totalBeats; b++) {
            if (fx.effectAbortToken !== token) return;
            // Sidechain duck right on kick transient, then swell up through the beat
            await Promise.all([
              setVolRatio(0.54),
              setEqCurve([10.5, 8.0, -2.0, 1.0, 3.5, 5.5], true),
            ]);
            await sleep(beatMs * 0.24);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.82);
            await sleep(beatMs * 0.26);
            if (fx.effectAbortToken !== token) return;
            await Promise.all([
              setVolRatio(1.0),
              setEqCurve([6.5, 4.5, -1.5, 1.0, 3.0, 4.5], true),
            ]);
            await sleep(beatMs * 0.5);
          }
        }
      } finally {
        if (fx.effectAbortToken === token) {
          fx.activeEffect = null;
          await restoreRestingAudio();
        }
      }
    })();

    return fx.getStatus();
  };

  fx.setAutopilot = async (intensity, opts = {}) => {
    if (fx.autopilotTimer) {
      clearInterval(fx.autopilotTimer);
      fx.autopilotTimer = null;
    }

    if (intensity === 'off') {
      fx.autopilotEnabled = false;
      fx.intensity = 'off';
      if (opts.clubBoost === false || opts.clubBoost === undefined) {
        fx.clubBoostEnabled = false;
      }
      fx.effectAbortToken++;
      fx.activeEffect = null;
      await restoreRestingAudio();
      return fx.getStatus();
    }

    fx.autopilotEnabled = true;
    fx.intensity = intensity;
    fx.clubBoostEnabled = opts.clubBoost !== false;
    await restoreRestingAudio();

    if (opts.playlistUri) {
      await fx.cachePlaylistExits(opts.playlistUri);
    } else {
      const st = getActiveState();
      if (st?.contextUri) await fx.cachePlaylistExits(st.contextUri);
    }

    const cooldownByIntensity = {
      club: 34000,
      hype: 21000,
      insane: 13500,
    };
    const rotation = ['bass_drop', 'filter_sweep', 'beat_gate', 'telephone_megaphone', 'pump_bounce'];

    fx.autopilotTimer = setInterval(async () => {
      if (!fx.autopilotEnabled || fx.activeEffect) return;
      const st = getActiveState();
      if (!st || st.isPaused) return;

      const exitMs = (st.trackUid && fx.transitionExitCache.get(st.trackUid)) || (st.durMs - 20000);
      // Stay clear of first 9s (incoming transition) and 5.5s before outgoing transition
      if (st.posMs < 9000 || st.posMs > exitMs - 5500) return;

      const cooldown = cooldownByIntensity[fx.intensity] || 20000;
      if (Date.now() - fx.lastTriggerMs < cooldown) return;

      const chosen = rotation[fx.cycleIndex % rotation.length];
      fx.cycleIndex++;
      const bars = chosen === 'bass_drop' ? 4 : chosen === 'beat_gate' ? 1 : 2;
      await fx.runEffect(chosen, bars).catch(() => undefined);
    }, 1500);

    return fx.getStatus();
  };

  fx.stopAll = async () => {
    if (fx.autopilotTimer) {
      clearInterval(fx.autopilotTimer);
      fx.autopilotTimer = null;
    }
    fx.autopilotEnabled = false;
    fx.intensity = 'off';
    fx.clubBoostEnabled = false;
    fx.effectAbortToken++;
    fx.activeEffect = null;
    await restoreRestingAudio();
  };

  fx.getStatus = async () => {
    const st = getActiveState();
    if (st?.trackUri) {
      fx.currentBpm = await getTrackBpm(st.trackUri);
    }
    return {
      autopilotEnabled: fx.autopilotEnabled,
      intensity: fx.intensity,
      clubBoostEnabled: fx.clubBoostEnabled,
      activeEffect: fx.activeEffect,
      currentBpm: fx.currentBpm,
      effectsTriggeredCount: fx.effectsTriggeredCount,
      lastEffect: fx.lastEffect,
      eqBandsDb: { ...fx.eqBandsDb },
      baseVolume: fx.baseVolume,
    };
  };

  globalThis.__spotifyPartyFx = fx;
  return fx;
};
`;

export class LiveCdpSpotifyBridge implements SpotifyBridge {
  private readonly cdp: CdpClient;

  constructor(options?: { host?: string; port?: number }) {
    this.cdp = new CdpClient({ host: options?.host, port: options?.port });
  }

  async health(): Promise<HealthStatus> {
    try {
      const info = await this.cdp.evaluate<{
        runtimeMode: string;
        version: string | null;
        username: string | null;
        spicetifyReady: boolean;
        mixingApiReady: boolean;
        playlistApiReady: boolean;
        playerApiReady: boolean;
        eqSupported: boolean;
      }>(`
        ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
        const rt = getSpotifyRuntime();
        const eqSupported = typeof rt.EqualizerAPI?.isSupported === 'function' ? await rt.EqualizerAPI.isSupported() : Boolean(rt.EqualizerAPI);
        return {
          runtimeMode: rt.mode,
          version: rt.platform?.version ?? null,
          username: rt.platform?.username ?? null,
          spicetifyReady: Boolean(rt.PlaylistAPI && rt.RootlistAPI),
          mixingApiReady: Boolean(rt.PlaylistMixingAPI && typeof rt.PlaylistMixingAPI.setMixState === 'function'),
          playlistApiReady: Boolean(rt.PlaylistAPI && typeof rt.PlaylistAPI.getContents === 'function'),
          playerApiReady: Boolean(rt.PlayerAPI && typeof rt.PlayerAPI.play === 'function'),
          eqSupported,
        };
      `);

      const ready = info.spicetifyReady && info.mixingApiReady && info.playlistApiReady && info.playerApiReady;
      return {
        mode: 'live',
        connected: true,
        cdpPort: this.cdp.cdpPort,
        spicetifyReady: info.spicetifyReady,
        mixingApiReady: info.mixingApiReady,
        message: ready
          ? `Connected to Spotify Desktop (${info.version ?? 'live'}, user: ${info.username ?? 'active'}, bridge: ${info.runtimeMode}, live-6band-FX: ${info.eqSupported ? 'ready' : 'unavailable'}) with native PlaylistMixingAPI ready.`
          : `Connected to Spotify Desktop CDP (${info.runtimeMode}), but PlaylistMixingAPI is not ready. Ensure Spotify Premium is active.`,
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { RootlistAPI } = getSpotifyRuntime();
      const root = await RootlistAPI.getContents();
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistAPI, MetadataExtensions } = getSpotifyRuntime();
      const AUDIO_ATTRIBUTES_V2 = 222;
      const meta = await PlaylistAPI.getMetadata(input.uri);

      let items = [];
      const firstPage = await PlaylistAPI.getContents(input.uri, { offset: 0, limit: 500 });
      items = firstPage?.items ?? [];
      const totalLength = firstPage?.totalLength ?? items.length;
      while (items.length < totalLength && items.length < 2000) {
        const nextPage = await PlaylistAPI.getContents(input.uri, { offset: items.length, limit: 500 });
        const batch = nextPage?.items ?? [];
        if (!batch.length) break;
        items = items.concat(batch);
      }

      const attrMap = new Map();
      if (MetadataExtensions && typeof MetadataExtensions.fetch === 'function') {
        const trackUris = [...new Set(items.map((it) => it.uri).filter((u) => typeof u === 'string' && u.startsWith('spotify:track:')))];
        for (let i = 0; i < trackUris.length; i += 100) {
          const batch = trackUris.slice(i, i + 100);
          const resp = await MetadataExtensions.fetch(...batch.map((u) => [u, AUDIO_ATTRIBUTES_V2]));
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
      30_000,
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { RootlistAPI, PlaylistAPI } = getSpotifyRuntime();
      let uris = input.orderedTrackUris;
      if (!uris) {
        const contents = await PlaylistAPI.getContents(input.sourceUri, { offset: 0, limit: 500 });
        uris = (contents?.items ?? []).map((it) => it.uri).filter(Boolean);
      }

      const created = await RootlistAPI.createPlaylist(input.newName, { after: input.sourceUri });
      const newUri = typeof created === 'string' ? created : created?.uri;
      if (!newUri) throw new Error('Spotify RootlistAPI.createPlaylist did not return a URI');

      for (let i = 0; i < uris.length; i += 100) {
        const batch = uris.slice(i, i + 100);
        await PlaylistAPI.add(newUri, batch, { after: 'end' });
      }
      if (typeof PlaylistAPI.resync === 'function') {
        await PlaylistAPI.resync(newUri).catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, 600));
      return newUri;
      `,
      { sourceUri, newName, orderedTrackUris },
      35_000,
    );
  }

  async reorderPlaylist(playlistUri: string, orderedTrackUids: string[]): Promise<TrackWithMixData[]> {
    await this.cdp.evaluate<void, { uri: string; targetUids: string[] }>(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistAPI: api } = getSpotifyRuntime();
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const sameUids = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

      const readUids = async () => {
        const c = await api.getContents(input.uri, { offset: 0, limit: 500 });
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistAPI: api } = getSpotifyRuntime();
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
      await new Promise((r) => setTimeout(r, 400));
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const rt = getSpotifyRuntime();
      const AUDIO_ATTRIBUTES_V2 = 222;
      const url = 'https://api.spotify.com/v1/search?type=track&limit=' + encodeURIComponent(String(input.limit)) + '&q=' + encodeURIComponent(input.query);

      let data;
      if (rt.CosmosAsync) {
        data = await rt.CosmosAsync.get(url);
      } else {
        const session = rt.platform?.getSession?.();
        const token = session?.accessToken;
        if (!token) throw new Error('Spotify session accessToken unavailable for track search');
        const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
        if (!resp.ok) throw new Error('Spotify search HTTP ' + resp.status);
        data = await resp.json();
      }
      const items = data?.tracks?.items ?? [];

      const attrMap = new Map();
      if (rt.MetadataExtensions && typeof rt.MetadataExtensions.fetch === 'function' && items.length > 0) {
        const resp = await rt.MetadataExtensions.fetch(...items.map((it) => [it.uri, AUDIO_ATTRIBUTES_V2])).catch(() => ({}));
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI: mixing, PlaylistAPI: playlist } = getSpotifyRuntime();
      const check = async () => {
        const meta = await playlist.getMetadata(input.uri);
        const attrs = meta?.formatListData?.attributes;
        return attrs?.mix === 'true';
      };

      if ((await check()) === input.enabled) return input.enabled;
      await mixing.setMixState(input.uri, input.enabled);

      for (let i = 0; i < 12; i++) {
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI } = getSpotifyRuntime();
      const client = PlaylistMixingAPI?._automixClient;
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
    options?: { presetRank?: number; overridePresetId?: number },
  ): Promise<SavedTransition> {
    const presetRank = options?.presetRank ?? 0;
    const overridePresetId = options?.overridePresetId;

    const saved = await this.cdp.evaluate<
      SavedTransition,
      {
        playlistUri: string;
        fromRow: { uri: string; uid: string; speed: number };
        toRow: { uri: string; uid: string; speed: number };
        candidate: TransitionCandidate;
        presetRank: number;
        overridePresetId?: number;
      }
    >(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI: api } = getSpotifyRuntime();
      const speeds = { itemSpeedA: input.fromRow.speed, itemSpeedB: input.toRow.speed };
      const auto = await api.getAutoTransitionForTrackPair(input.fromRow.uri, input.toRow.uri, speeds).catch(() => null);
      const stored = await api
        .getCustomTransitionForTrackPair(input.playlistUri, input.fromRow.uri, input.toRow.uri, {
          trackAUid: input.fromRow.uid,
          ...speeds,
        })
        .catch(() => null);

      const presets = input.candidate.rankedPresets ?? [];
      let chosenPreset =
        presets[Math.min(Math.max(0, input.presetRank), Math.max(0, presets.length - 1))]?.preset ??
        presets[0]?.preset ??
        auto?.preset;

      if (typeof input.overridePresetId === 'number') {
        chosenPreset = { ...(chosenPreset || {}), id: input.overridePresetId };
      }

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

      if (globalThis.__spotifyPartyFx?.transitionExitCache && typeof transition.overlap?.startAMs === 'number') {
        globalThis.__spotifyPartyFx.transitionExitCache.set(input.fromRow.uid, transition.overlap.startAMs);
      }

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
        overridePresetId,
      },
    );

    if (saved.preset?.id !== undefined) {
      saved.preset = { ...saved.preset, label: labelForPresetId(saved.preset.id) };
    }
    return saved;
  }

  async resetTransition(playlistUri: string, fromRow: { uri: string; uid: string }): Promise<void> {
    await this.cdp.evaluate<void, { playlistUri: string; uid: string }>(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI } = getSpotifyRuntime();
      await PlaylistMixingAPI.setTransitionForTrack(input.playlistUri, input.uid, undefined);
      `,
      { playlistUri, uid: fromRow.uid },
    );
  }

  async getMixStats(playlistUri: string): Promise<MixStats> {
    return this.cdp.evaluate<MixStats, { uri: string }>(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI: api, PlaylistAPI } = getSpotifyRuntime();
      const contents = await PlaylistAPI.getContents(input.uri, { offset: 0, limit: 500 });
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
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlayerAPI, platform } = getSpotifyRuntime();
      const playlistId = input.uri.startsWith('spotify:playlist:') ? input.uri.split(':').pop() : null;
      if (playlistId && typeof platform?.getHistory === 'function') {
        platform.getHistory()?.push?.('/playlist/' + playlistId);
      }
      if (typeof PlayerAPI.setShuffle === 'function') {
        await PlayerAPI.setShuffle(false).catch(() => undefined);
      }
      const opts = input.startTrackUid ? { skipTo: { uid: input.startTrackUid } } : { skipTo: { index: 0 } };
      await PlayerAPI.play({ uri: input.uri }, { featureIdentifier: 'playlist' }, opts);
      for (let i = 0; i < 15; i++) {
        const s = PlayerAPI.getState?.();
        if (s?.context?.uri === input.uri && s?.item) {
          if (s.isPaused && typeof PlayerAPI.resume === 'function') {
            await PlayerAPI.resume().catch(() => undefined);
            await new Promise((r) => setTimeout(r, 250));
          }
          if (!PlayerAPI.getState?.()?.isPaused) break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      `,
      { uri: playlistUri, startTrackUid },
    );
    return this.getNowPlaying();
  }

  async previewTransition(
    playlistUri: string,
    fromRow: { uri: string; uid: string },
    toRow: { uri: string; uid: string },
  ): Promise<NowPlayingState> {
    await this.cdp.evaluate<
      void,
      { playlistUri: string; fromUri: string; fromUid: string; toUri: string; toUid: string }
    >(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlaylistMixingAPI, PlayerAPI } = getSpotifyRuntime();
      if (typeof PlayerAPI?.setShuffle === 'function') {
        await PlayerAPI.setShuffle(false).catch(() => undefined);
      }
      await PlaylistMixingAPI.playTransition(
        input.fromUri,
        input.toUri,
        input.playlistUri,
        { trackAUid: input.fromUid, trackBUid: input.toUid, itemSpeedA: 1, itemSpeedB: 1 },
      );
      await new Promise((r) => setTimeout(r, 500));
      `,
      {
        playlistUri,
        fromUri: fromRow.uri,
        fromUid: fromRow.uid,
        toUri: toRow.uri,
        toUid: toRow.uid,
      },
    );
    return this.getNowPlaying();
  }

  async playbackControl(
    action: 'play' | 'pause' | 'next' | 'previous' | 'seek',
    positionMs?: number,
  ): Promise<NowPlayingState> {
    await this.cdp.evaluate<void, { action: string; positionMs?: number }>(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlayerAPI, LegacyPlayer } = getSpotifyRuntime();
      if (LegacyPlayer) {
        switch (input.action) {
          case 'play': LegacyPlayer.play(); break;
          case 'pause': LegacyPlayer.pause(); break;
          case 'next': LegacyPlayer.next(); break;
          case 'previous': LegacyPlayer.back(); break;
          case 'seek': if (typeof input.positionMs === 'number') LegacyPlayer.seek(input.positionMs); break;
        }
      } else if (PlayerAPI) {
        switch (input.action) {
          case 'play': await PlayerAPI.resume(); break;
          case 'pause': await PlayerAPI.pause(); break;
          case 'next': await PlayerAPI.skipToNext(); break;
          case 'previous': await PlayerAPI.skipToPrevious(); break;
          case 'seek': if (typeof input.positionMs === 'number') await PlayerAPI.seekTo(input.positionMs); break;
        }
      }
      await new Promise((r) => setTimeout(r, 350));
      `,
      { action, positionMs },
    );
    return this.getNowPlaying();
  }

  async getNowPlaying(): Promise<NowPlayingState> {
    return this.cdp.evaluate<NowPlayingState>(`
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { PlayerAPI, LegacyPlayer } = getSpotifyRuntime();
      const data = LegacyPlayer?.data ?? PlayerAPI?.getState?.();
      const item = data?.item;

      let positionMs = 0;
      if (LegacyPlayer?.getProgress) {
        positionMs = LegacyPlayer.getProgress();
      } else if (typeof data?.positionAsOfTimestamp === 'number') {
        const elapsed = data.isPaused ? 0 : Math.max(0, Date.now() - (data.timestamp ?? Date.now()));
        positionMs = data.positionAsOfTimestamp + elapsed;
      }

      const durationMs =
        LegacyPlayer?.getDuration?.() ??
        (typeof data?.duration === 'number' ? data.duration : (item?.duration?.milliseconds ?? 0)) ??
        0;
      const contextUri = data?.context?.uri || null;
      const next = data?.nextItems?.[0] ?? null;

      return {
        isPlaying: Boolean(LegacyPlayer?.isPlaying ? LegacyPlayer.isPlaying() : (item && !data?.isPaused)),
        contextUri,
        trackUri: item?.uri ?? null,
        trackUid: item?.uid ?? null,
        trackName: item?.name ?? null,
        artists: Array.isArray(item?.artists) ? item.artists.map((a) => a.name).filter(Boolean) : [],
        positionMs: Math.min(durationMs || positionMs, Math.max(0, Math.round(positionMs))),
        durationMs,
        remainingMs: Math.max(0, durationMs - Math.round(positionMs)),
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

  async triggerDjEffect(effect: DjEffectName, bars?: number): Promise<PartyFxStatus> {
    return this.cdp.evaluate<PartyFxStatus, { effect: DjEffectName; bars?: number }>(
      `
      ${ENSURE_PARTY_FX_ENGINE_SNIPPET}
      const fx = await ensurePartyFxEngine();
      return fx.runEffect(input.effect, input.bars);
      `,
      { effect, bars },
    );
  }

  async setPartyFxAutopilot(
    intensity: FxAutopilotIntensity,
    options?: { playlistUri?: string; clubBoost?: boolean },
  ): Promise<PartyFxStatus> {
    return this.cdp.evaluate<
      PartyFxStatus,
      { intensity: FxAutopilotIntensity; playlistUri?: string; clubBoost?: boolean }
    >(
      `
      ${ENSURE_PARTY_FX_ENGINE_SNIPPET}
      const fx = await ensurePartyFxEngine();
      return fx.setAutopilot(input.intensity, {
        playlistUri: input.playlistUri,
        clubBoost: input.clubBoost,
      });
      `,
      {
        intensity,
        playlistUri: options?.playlistUri,
        clubBoost: options?.clubBoost,
      },
    );
  }

  async getPartyFxStatus(): Promise<PartyFxStatus> {
    return this.cdp.evaluate<PartyFxStatus>(`
      ${ENSURE_PARTY_FX_ENGINE_SNIPPET}
      const fx = await ensurePartyFxEngine();
      return fx.getStatus();
    `);
  }
}

export { pairKey };
