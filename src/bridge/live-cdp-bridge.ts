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
  TrackStructure,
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
  const ConnectDevicesAPI = resolveService('ConnectDevicesAPI');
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
    ConnectDevicesAPI,
    EqualizerAPI,
    MetadataExtensions,
    CosmosAsync: null,
    LegacyPlayer: null,
  };
};
`;

/**
 * In-client Structure-Aware & Beat-Grid-Locked DJ FX Engine v4 (`globalThis.__spotifyPartyFx`).
 * Uses Spotify's internal extensions 217 (exact sub-ms beat/downbeat grid), 222 (root musical key & BPM),
 * and 237 (20ms 3-band lows/mids/highs waveform) to pre-map real breakdown -> chorus drops per song,
 * landing every build, filter sweep, and CDJ-3000 Slip-Mode Loop Roll dead-on Beat 1 in the song's key.
 */
const ENSURE_PARTY_FX_ENGINE_SNIPPET = `
${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
const ensurePartyFxEngine = async () => {
  const rt = getSpotifyRuntime();
  if (globalThis.__spotifyPartyFx && globalThis.__spotifyPartyFx.version === 5) {
    return globalThis.__spotifyPartyFx;
  }
  if (globalThis.__spotifyPartyFx?.stopAll) {
    await globalThis.__spotifyPartyFx.stopAll().catch(() => undefined);
  }

  const eq = rt.EqualizerAPI;
  const playback = rt.PlaybackAPI;
  const player = rt.PlayerAPI;
  const connectDevices = rt.ConnectDevicesAPI ?? null;
  const metaExt = rt.MetadataExtensions;
  const mixing = rt.PlaylistMixingAPI;
  const playlistApi = rt.PlaylistAPI;

  if (!eq || !playback || !player) {
    throw new Error('EqualizerAPI / PlaybackAPI / PlayerAPI unavailable in Spotify runtime');
  }

  const CLUB_CURVE = [5.0, 3.5, -1.6, 0.5, 2.4, 3.8];
  const FLAT_CURVE = [0, 0, 0, 0, 0, 0];

  // Musical root-note -> warm club sub-bass fundamental Hz (38-74 Hz sweet spot, 100% in-key!)
  const NOTE_TO_SUB_HZ = {
    'C': 65.41, 'C#': 69.30, 'DB': 69.30,
    'D': 73.42, 'D#': 38.89, 'EB': 38.89,
    'E': 41.20,
    'F': 43.65, 'F#': 46.25, 'GB': 46.25,
    'G': 49.00, 'G#': 51.91, 'AB': 51.91,
    'A': 55.00, 'A#': 58.27, 'BB': 58.27,
    'B': 61.74,
  };

  const initialVol = await playback.getVolume().catch(() => 1);

  // --- WebAudio 48kHz Studio DJ FX Bus (subtle, key-tuned, brickwall-limited) ---
  let audioCtx = null;
  let masterBus = null;
  let voiceBus = null;
  let noiseBuf = null;
  let softClipCurve = null;

  const ensureWebAudio = async () => {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AC();
      const comp = audioCtx.createDynamicsCompressor();
      comp.threshold.value = -6;
      comp.knee.value = 8;
      comp.ratio.value = 12;
      comp.attack.value = 0.003;
      comp.release.value = 0.15;

      masterBus = audioCtx.createGain();
      masterBus.gain.value = 0.52; // Balanced to sit inside the track rather than overpowering it

      voiceBus = audioCtx.createGain();
      voiceBus.gain.value = 1.0;

      voiceBus.connect(comp);
      comp.connect(masterBus);
      masterBus.connect(audioCtx.destination);

      const sr = audioCtx.sampleRate;
      const len = Math.floor(sr * 2.5);
      noiseBuf = audioCtx.createBuffer(2, len, sr);
      for (let ch = 0; ch < 2; ch++) {
        const data = noiseBuf.getChannelData(ch);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }

      softClipCurve = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const x = (i * 2) / 512 - 1;
        softClipCurve[i] = Math.tanh(x * 1.8);
      }
    }
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => undefined);
    }
    return { ctx: audioCtx, out: voiceBus };
  };

  const abortWebAudioVoices = () => {
    if (!audioCtx || !voiceBus || !masterBus) return;
    try {
      const now = audioCtx.currentTime;
      const oldBus = voiceBus;
      oldBus.gain.cancelScheduledValues(now);
      oldBus.gain.setValueAtTime(oldBus.gain.value, now);
      oldBus.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
      setTimeout(() => { try { oldBus.disconnect(); } catch {} }, 60);

      const comp = audioCtx.createDynamicsCompressor();
      comp.threshold.value = -6;
      comp.knee.value = 8;
      comp.ratio.value = 12;
      comp.attack.value = 0.003;
      comp.release.value = 0.15;
      voiceBus = audioCtx.createGain();
      voiceBus.gain.value = 1.0;
      voiceBus.connect(comp);
      comp.connect(masterBus);
    } catch {}
  };

  // Key-tuned warm sub-bass drop reinforcement + silky airy cymbal breath (zero dissonant pitch!)
  const synthKeyTunedSubImpact = async (rootSubHz = 55.0, intensity = 0.85) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.004;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    // Quick punch transient from octave above down into exact root sub-fundamental!
    osc.frequency.setValueAtTime(rootSubHz * 2.0, t0);
    osc.frequency.exponentialRampToValueAtTime(rootSubHz, t0 + 0.085);
    osc.frequency.setValueAtTime(rootSubHz, t0 + 0.65);

    const shaper = ctx.createWaveShaper();
    shaper.curve = softClipCurve;

    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.001, t0);
    subGain.gain.linearRampToValueAtTime(0.82 * intensity, t0 + 0.01);
    subGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.72);

    osc.connect(shaper).connect(subGain).connect(out);
    osc.start(t0);
    osc.stop(t0 + 0.76);

    // Subtle airy stereo shimmer wash on Beat 1
    const air = ctx.createBufferSource();
    air.buffer = noiseBuf;
    air.loop = true;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(5800, t0);
    const airGain = ctx.createGain();
    airGain.gain.setValueAtTime(0.22 * intensity, t0);
    airGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.95);
    air.connect(hp).connect(airGain).connect(out);
    air.start(t0);
    air.stop(t0 + 1.0);
  };

  // Pioneer DJM-style key-neutral airy white-noise filter breath + optional exact-beat brushed snare ticks
  const synthAirFilterSweep = async (durationSec, beatOffsetsSec = []) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.005;
    const tEnd = t0 + Math.max(0.25, durationSec);

    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 4.2;
    bp.frequency.setValueAtTime(420, t0);
    bp.frequency.exponentialRampToValueAtTime(9200, tEnd);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.01, t0);
    nGain.gain.exponentialRampToValueAtTime(0.30, tEnd - 0.04);
    nGain.gain.linearRampToValueAtTime(0.0001, tEnd + 0.015);

    noise.connect(bp).connect(nGain).connect(out);
    noise.start(t0);
    noise.stop(tEnd + 0.04);

    // Crisp, subtle hi-hat / brushed snare ticks placed ONLY on exact beat subdivisions
    for (let i = 0; i < beatOffsetsSec.length; i++) {
      const at = t0 + beatOffsetsSec[i];
      if (at >= tEnd - 0.02) continue;
      const prog = beatOffsetsSec[i] / Math.max(0.2, durationSec);
      const tick = ctx.createBufferSource();
      tick.buffer = noiseBuf;
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 3200 + prog * 2400;
      f.Q.value = 1.8;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.10 + prog * 0.22, at);
      g.gain.exponentialRampToValueAtTime(0.001, at + 0.075);
      tick.connect(f).connect(g).connect(out);
      tick.start(at, (i * 0.17) % 1.5);
      tick.stop(at + 0.085);
    }
  };

  // Manual-only FX primitives (kept ONLY when user explicitly calls trigger_dj_effect, NEVER in autopilot!)
  const synthReggaetonAirhorn = async (beatSec, triple = true) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const hornFreqs = [392.0, 466.16, 554.37, 595.0];
    const blasts = triple
      ? [{ start: t0, dur: 0.12 }, { start: t0 + 0.16, dur: 0.12 }, { start: t0 + 0.32, dur: 0.65 }]
      : [{ start: t0, dur: 0.48 }];
    for (const b of blasts) {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, b.start);
      g.gain.linearRampToValueAtTime(0.34, b.start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, b.start + b.dur);
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 1650;
      f.Q.value = 1.0;
      f.connect(g).connect(out);
      for (const hz of hornFreqs) {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.setValueAtTime(hz * 0.97, b.start);
        o.frequency.exponentialRampToValueAtTime(hz, b.start + 0.03);
        o.connect(f);
        o.start(b.start);
        o.stop(b.start + b.dur + 0.02);
      }
    }
  };

  const synthVinylSpinback = async (durationSec = 0.75) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const tPeak = t0 + durationSec * 0.78;
    const tEnd = t0 + durationSec;
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 4.0;
    bp.frequency.setValueAtTime(340, t0);
    bp.frequency.exponentialRampToValueAtTime(4600, tPeak);
    bp.frequency.exponentialRampToValueAtTime(140, tEnd);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.04, t0);
    g.gain.linearRampToValueAtTime(0.50, tPeak);
    g.gain.exponentialRampToValueAtTime(0.001, tEnd);
    noise.connect(bp).connect(g).connect(out);
    noise.start(t0);
    noise.stop(tEnd + 0.03);
  };

  const synthDubSiren = async (durationSec, beatSec) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const tEnd = t0 + durationSec;
    const carrier = ctx.createOscillator();
    carrier.type = 'triangle';
    carrier.frequency.setValueAtTime(640, t0);
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(5.0, t0);
    lfo.frequency.linearRampToValueAtTime(10.0, tEnd);
    const depth = ctx.createGain();
    depth.gain.value = 210;
    lfo.connect(depth).connect(carrier.frequency);
    const delay = ctx.createDelay(1.5);
    delay.delayTime.value = Math.min(0.5, Math.max(0.15, beatSec * 0.5));
    const fb = ctx.createGain();
    fb.gain.value = 0.38;
    delay.connect(fb).connect(delay);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.26, t0);
    g.gain.exponentialRampToValueAtTime(0.001, tEnd);
    carrier.connect(g);
    g.connect(out);
    g.connect(delay);
    delay.connect(out);
    lfo.start(t0);
    carrier.start(t0);
    lfo.stop(tEnd + 0.03);
    carrier.stop(tEnd + 0.03);
  };

  const fx = {
    version: 5,
    scopedPlaylistUri: null,
    autopilotEnabled: false,
    intensity: 'off',
    clubBoostEnabled: false,
    activeEffect: null,
    effectAbortToken: 0,
    autopilotTimer: null,
    analysisCache: new Map(), // trackUri -> { bpm, rootKey, rootSubHz, beatsMs, downbeatsMs, bars }
    activeTrackPlan: null,    // { trackUri, trackUid, cues: ScheduledTrackCue[] }
    analyzingUri: null,
    transitionExitCache: new Map(),
    currentBpm: null,
    trackRootKey: null,
    effectsTriggeredCount: 0,
    lastEffect: null,
    baseVolume: typeof initialVol === 'number' && initialVol > 0.15 ? initialVol : 1,
    eqBandsDb: { '60Hz': 0, '150Hz': 0, '400Hz': 0, '1kHz': 0, '2.4kHz': 0, '15kHz': 0 },
  };

  const fmtTime = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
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
    const activeDev = connectDevices?.getActiveDevice?.();
    if (activeDev && activeDev.isLocal === false) return;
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

  // --- Deep Structural Beat-Grid + 3-Band Waveform Analyzer (Extensions 217, 222, 237) ---
  const analyzeTrack = async (trackUri) => {
    if (!trackUri) return null;
    if (fx.analysisCache.has(trackUri)) return fx.analysisCache.get(trackUri);

    try {
      const resp = await metaExt?.fetch?.([trackUri, 217, 222, 237]);
      const d = resp?.[trackUri] || {};
      const rawBpm = d[222]?.bpm;
      const bpm = typeof rawBpm === 'number' && rawBpm > 40 && rawBpm < 220 ? rawBpm : 105;
      const rootKey = (d[222]?.key?.key || 'A').toUpperCase();
      const rootSubHz = NOTE_TO_SUB_HZ[rootKey] || 55.0;

      const rawBeats = d[217]?.beats || [];
      const beatsMs = rawBeats.map((b) => Math.round(b.time * 1000));
      const downbeatsMs = rawBeats.filter((b) => b.value === 1).map((b) => Math.round(b.time * 1000));

      const wf = d[237];
      const bars = [];
      if (wf?.lows?.length && downbeatsMs.length > 2) {
        const winMs = wf.sampleWindowSizeMs || 20;
        for (let i = 0; i < downbeatsMs.length - 1; i++) {
          const s0 = Math.max(0, Math.floor(downbeatsMs[i] / winMs));
          const s1 = Math.min(wf.lows.length, Math.ceil(downbeatsMs[i + 1] / winMs));
          let l = 0, m = 0, h = 0;
          const n = Math.max(1, s1 - s0);
          for (let s = s0; s < s1; s++) {
            l += wf.lows[s];
            m += wf.mids[s];
            h += wf.highs[s];
          }
          bars.push({
            idx: i,
            startMs: downbeatsMs[i],
            endMs: downbeatsMs[i + 1],
            low: l / n,
            mh: (m + h) / n,
          });
        }
      }

      const info = { bpm: Math.round(bpm), exactBpm: bpm, rootKey, rootSubHz, beatsMs, downbeatsMs, bars };
      fx.analysisCache.set(trackUri, info);
      return info;
    } catch {
      return { bpm: 105, exactBpm: 105, rootKey: 'A', rootSubHz: 55.0, beatsMs: [], downbeatsMs: [], bars: [] };
    }
  };

  // Build surgical, musically timed cues for the active track (ONLY on real breakdown -> chorus drops!)
  const buildTrackCuePlan = async (st) => {
    const analysis = await analyzeTrack(st.trackUri);
    if (!analysis) return null;
    fx.currentBpm = analysis.bpm;
    fx.trackRootKey = analysis.rootKey;

    const exitMs = (st.trackUid && fx.transitionExitCache.get(st.trackUid)) || (st.durMs - 18000);
    const bars = analysis.bars;
    const maxCues = fx.intensity === 'club' ? 2 : fx.intensity === 'hype' ? 3 : 4;
    const minSpacingMs = fx.intensity === 'insane' ? 22000 : 28000;

    const candidates = [];
    if (bars.length >= 12) {
      const avgLow = bars.reduce((a, b) => a + b.low, 0) / bars.length;
      const avgMh = bars.reduce((a, b) => a + b.mh, 0) / bars.length;

      for (let b = 4; b < bars.length - 6; b++) {
        const dropMs = bars[b].startMs;
        if (dropMs < 13500 || dropMs > exitMs - 8500) continue;

        const preLow = (bars[b - 2].low + bars[b - 1].low) / 2;
        const postLow = (bars[b].low + bars[b + 1].low + (bars[b + 2]?.low ?? bars[b + 1].low)) / 3;
        const preMh = (bars[b - 2].mh + bars[b - 1].mh) / 2;
        const postMh = (bars[b].mh + bars[b + 1].mh + (bars[b + 2]?.mh ?? bars[b + 1].mh)) / 3;

        const lowJump = (postLow - preLow) / Math.max(4, avgLow);
        const mhJump = (postMh - preMh) / Math.max(6, avgMh);
        const phraseBonus = b % 8 === 0 ? 0.35 : b % 4 === 0 ? 0.2 : 0;
        const score = Math.max(lowJump * 1.8, mhJump * 1.45) + phraseBonus;

        if (score > 0.50 && (postLow > avgLow * 0.8 || postMh > avgMh * 0.9)) {
          candidates.push({
            dropBar: b,
            buildStartMs: bars[b - 2].startMs,
            oneBarStartMs: bars[b - 1].startMs,
            dropMs,
            score,
            kind: lowJump >= mhJump ? 'bass_drop' : 'chorus_surge',
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const c of candidates) {
      if (picked.every((p) => Math.abs(p.dropMs - c.dropMs) >= minSpacingMs)) {
        picked.push(c);
        if (picked.length >= maxCues) break;
      }
    }
    picked.sort((a, b) => a.dropMs - b.dropMs);

    // Assign musical, non-gimmicky club DJ techniques to each real drop:
    // Top drop gets 'bass_drop', others alternate 'beat_loop_roll' (CDJ Slip-Mode) and 'filter_sweep'
    const topDropMs = [...picked].sort((a, b) => b.score - a.score)[0]?.dropMs;
    const altMoves = fx.intensity === 'club'
      ? ['filter_sweep', 'bass_drop']
      : ['beat_loop_roll', 'filter_sweep', 'bass_drop'];

    const cues = picked.map((c, idx) => {
      const assignedEffect = c.dropMs === topDropMs ? 'bass_drop' : altMoves[idx % altMoves.length];
      return {
        dropBar: c.dropBar,
        buildStartMs: c.buildStartMs,
        oneBarStartMs: c.oneBarStartMs,
        dropMs: c.dropMs,
        dropTimeFormatted: fmtTime(c.dropMs),
        kind: c.kind,
        assignedEffect,
        fired: st.posMs > c.dropMs - 400,
      };
    });

    return {
      trackUri: st.trackUri,
      trackUid: st.trackUid,
      analysis,
      cues,
    };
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

  // Snap manual on-demand triggers to the very next real beat or bar downbeat from ext 217!
  const snapToGridTarget = (analysis, posMs, barsAhead = 2) => {
    const beatMs = 60000 / (analysis?.exactBpm || 105);
    const dbs = analysis?.downbeatsMs || [];
    if (dbs.length > 4) {
      const nextDbIdx = dbs.findIndex((ms) => ms >= posMs - 40);
      if (nextDbIdx >= 0 && dbs[nextDbIdx] - posMs <= 1400) {
        const startMs = dbs[nextDbIdx];
        const targetIdx = Math.min(dbs.length - 1, nextDbIdx + barsAhead);
        const dropMs = dbs[targetIdx] > startMs ? dbs[targetIdx] : Math.round(startMs + barsAhead * 4 * beatMs);
        return { waitMs: Math.max(0, startMs - posMs), startMs, dropMs };
      }
    }
    // Fallback: snap to nearest beat from beatsMs
    const bts = analysis?.beatsMs || [];
    const nextBeat = bts.find((ms) => ms >= posMs - 30);
    const waitMs = nextBeat && nextBeat - posMs <= 600 ? Math.max(0, nextBeat - posMs) : 0;
    const startMs = posMs + waitMs;
    return { waitMs, startMs, dropMs: Math.round(startMs + barsAhead * 4 * beatMs) };
  };

  // Core musical effect runner; accepts optional 'cueTiming' ({ startMs, dropMs }) from structural drop scheduler
  fx.runEffect = async (effectName, requestedBars, cueTiming = null) => {
    if (effectName === 'reset_clean') {
      await fx.stopAll();
      return fx.getStatus();
    }
    if (effectName === 'club_boost') {
      fx.effectAbortToken++;
      abortWebAudioVoices();
      fx.activeEffect = null;
      fx.clubBoostEnabled = true;
      await restoreRestingAudio();
      return fx.getStatus();
    }

    const token = ++fx.effectAbortToken;
    const st = getActiveState();
    const analysis = await analyzeTrack(st?.trackUri);
    const bpm = analysis?.bpm ?? 105;
    const exactBpm = analysis?.exactBpm ?? 105;
    const rootSubHz = analysis?.rootSubHz ?? 55.0;
    fx.currentBpm = bpm;
    fx.trackRootKey = analysis?.rootKey ?? null;
    const beatMs = Math.max(260, Math.min(900, 60000 / exactBpm));
    const beatSec = beatMs / 1000;

    if (!fx.activeEffect) {
      const curVol = await playback.getVolume().catch(() => fx.baseVolume);
      if (typeof curVol === 'number' && curVol > 0.35) fx.baseVolume = curVol;
    }

    fx.activeEffect = effectName;
    fx.effectsTriggeredCount++;
    fx.lastEffect = {
      name: effectName,
      trackName: st?.trackName ?? null,
      atIso: new Date().toISOString(),
    };

    const restCurve = fx.clubBoostEnabled ? CLUB_CURVE : FLAT_CURVE;

    (async () => {
      try {
        // Snap manual calls cleanly onto Spotify's real beat/bar grid!
        let targetDropMs = cueTiming?.dropMs ?? null;
        let anchorStartMs = cueTiming?.startMs ?? null;
        if (!cueTiming && st && !st.isPaused) {
          const barsForMove = effectName === 'beat_loop_roll' || effectName === 'beat_gate' ? 1 : (requestedBars ?? 2);
          const snapped = snapToGridTarget(analysis, st.posMs, barsForMove);
          if (snapped.waitMs > 15) {
            await sleep(snapped.waitMs);
            if (fx.effectAbortToken !== token) return;
          }
          anchorStartMs = snapped.startMs;
          targetDropMs = snapped.dropMs;
        }

        const nowSnap = getActiveState();
        const curPos = nowSnap?.posMs ?? anchorStartMs ?? 20000;
        const buildDurationMs = targetDropMs && targetDropMs > curPos + 600
          ? targetDropMs - curPos
          : Math.round((requestedBars ?? 2) * 4 * beatMs);

        if (effectName === 'bass_drop') {
          // MUSICAL PRE-DROP TENSION BUILD -> LANDING DEAD-ON 'targetDropMs' IN THE SONG'S KEY!
          // Build ticks placed on exact real beats from ext 217 (accelerating 1/2 -> 1/4 only in final bar)
          const tickOffsetsSec = [];
          const durSec = buildDurationMs / 1000;
          let tSec = beatSec;
          while (tSec < durSec - 0.12) {
            const p = tSec / durSec;
            tickOffsetsSec.push(tSec);
            tSec += p < 0.55 ? beatSec * 0.5 : beatSec * 0.25;
          }
          await synthAirFilterSweep(durSec, tickOffsetsSec);

          const preMuteWindowMs = Math.min(260, Math.round(beatMs * 0.42));
          const sweepMs = Math.max(400, buildDurationMs - preMuteWindowMs);
          const stepMs = 40;
          const steps = Math.max(8, Math.round(sweepMs / stepMs));
          const highPassTarget = [-12.0, -11.5, -5.5, 2.0, 5.5, 8.0];
          const tWallStart = Date.now();

          for (let i = 1; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const elapsed = Date.now() - tWallStart;
            const t = Math.min(1, elapsed / sweepMs);
            await setEqCurve(lerpCurve(restCurve, highPassTarget, Math.pow(t, 0.8)), true);
            if (t > 0.7) {
              await setVolRatio(1 - ((t - 0.7) / 0.3) * 0.28);
            }
            if (elapsed >= sweepMs) break;
            await sleep(Math.min(stepMs, Math.max(10, sweepMs - elapsed)));
          }

          if (fx.effectAbortToken !== token) return;
          // Tight pre-drop breath pocket right before Beat 1 of the song's real drop!
          await setVolRatio(0.32);
          const remToDrop = targetDropMs
            ? Math.max(40, Math.min(400, targetDropMs - (getActiveState()?.posMs ?? targetDropMs)))
            : preMuteWindowMs;
          await sleep(remToDrop);

          if (fx.effectAbortToken !== token) return;
          // EXACT BEAT 1 OF THE CHORUS: Key-tuned sub thump + full bass slam!
          const slamCurve = [10.5, 8.0, -2.0, 1.0, 3.5, 5.0];
          await Promise.all([
            synthKeyTunedSubImpact(rootSubHz, 0.88),
            setVolRatio(1.0),
            setEqCurve(slamCurve, true),
          ]);

          // Smoothly glide from +10.5dB slam back to warm Club PA curve over 2 bars
          const settleMs = Math.round(beatMs * 8);
          for (let s = 1; s <= 8; s++) {
            await sleep(Math.round(settleMs / 8));
            if (fx.effectAbortToken !== token) return;
            await setEqCurve(lerpCurve(slamCurve, restCurve, s / 8), true);
          }
        } else if (effectName === 'beat_loop_roll') {
          // PIONEER CDJ-3000 "SLIP-MODE" 1-BAR BEAT-REPEAT FILL INTO THE REAL CHORUS DROP!
          // Starts on exact bar downbeat 'anchorMs', loops 1 beat -> 1/2 beat -> 1/4 beat across 1 bar,
          // then seeks straight to 'dropMs' so Beat 1 of the real chorus lands with ZERO timeline shift!
          const anchorMs = Math.max(500, Math.round(anchorStartMs ?? curPos));
          const oneBarMs = targetDropMs && targetDropMs > anchorMs + 800
            ? targetDropMs - anchorMs
            : Math.round(beatMs * 4);
          const releaseTargetMs = anchorMs + oneBarMs;
          const bUnit = oneBarMs / 4;

          await synthAirFilterSweep(oneBarMs / 1000, []);
          await setEqCurve([-8.5, -6.5, -1.5, 2.5, 5.0, 7.0], true);

          // Exact 4.0-beat CDJ division pattern: 1 + 1 + 0.5 + 0.5 + 0.25*4 = 4.0 beats!
          const slices = [bUnit, bUnit, bUnit * 0.5, bUnit * 0.5, bUnit * 0.25, bUnit * 0.25, bUnit * 0.25, bUnit * 0.25];
          const wallEnd = Date.now() + oneBarMs;

          for (let i = 0; i < slices.length; i++) {
            if (fx.effectAbortToken !== token) return;
            const rem = wallEnd - Date.now();
            if (rem <= 45) break;
            await player.seekTo(anchorMs).catch(() => undefined);
            await sleep(Math.min(Math.max(65, Math.round(slices[i])), rem));
          }

          if (fx.effectAbortToken !== token) return;
          // CDJ SLIP-MODE RELEASE: Jump directly onto Beat 1 of the real chorus ('releaseTargetMs')!
          await player.seekTo(releaseTargetMs).catch(() => undefined);
          await Promise.all([
            synthKeyTunedSubImpact(rootSubHz, 0.82),
            setVolRatio(1.0),
            setEqCurve([10.0, 7.5, -2.0, 1.0, 3.5, 4.8], true),
          ]);
          await sleep(Math.round(beatMs * 4));
        } else if (effectName === 'filter_sweep') {
          // SMOOTH 2-BAR ANALOG DJ COLOR-FILTER WASH LANDING WIDE-OPEN ON 'targetDropMs'!
          await synthAirFilterSweep(buildDurationMs / 1000, []);
          const stepMs = 40;
          const steps = Math.max(12, Math.round(buildDurationMs / stepMs));
          const lowPassWarm = [5.5, 4.0, -4.5, -11.0, -12.0, -12.0];
          const midSweep = [1.5, 1.0, 5.5, 7.5, 4.0, -4.0];
          const brightOpen = [8.0, 5.5, -1.5, 1.5, 5.5, 8.5];
          const tWallStart = Date.now();

          for (let i = 1; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const elapsed = Date.now() - tWallStart;
            const t = Math.min(1, elapsed / buildDurationMs);
            let curve;
            if (t < 0.5) curve = lerpCurve(lowPassWarm, midSweep, t / 0.5);
            else curve = lerpCurve(midSweep, brightOpen, (t - 0.5) / 0.5);
            await setEqCurve(curve, true);
            if (elapsed >= buildDurationMs) break;
            await sleep(Math.min(stepMs, Math.max(10, buildDurationMs - elapsed)));
          }
          if (fx.effectAbortToken === token) {
            await Promise.all([
              synthKeyTunedSubImpact(rootSubHz, 0.65),
              setEqCurve([9.0, 6.5, -1.8, 1.0, 3.5, 5.0], true),
            ]);
            await sleep(Math.round(beatMs * 4));
          }
        } else if (effectName === 'pump_bounce') {
          // SUBTLE, GROOVE-LOCKED DEMBOW SUB-BASS PULSE ON REAL BEAT TIMESTAMPS (80%..100% smooth bounce)
          const totalBeats = (requestedBars ?? 2) * 4;
          for (let b = 0; b < totalBeats; b++) {
            if (fx.effectAbortToken !== token) return;
            await Promise.all([
              setVolRatio(0.78),
              setEqCurve([9.5, 7.0, -2.0, 0.8, 3.0, 4.5], true),
            ]);
            await sleep(Math.round(beatMs * 0.25));
            if (fx.effectAbortToken !== token) return;
            await Promise.all([
              setVolRatio(1.0),
              setEqCurve([6.0, 4.2, -1.6, 0.5, 2.5, 4.0], true),
            ]);
            await sleep(Math.round(beatMs * 0.75));
          }
        } else if (effectName === 'beat_gate') {
          // Beat-grid-locked rhythmic trance gate (manual request)
          const totalBeats = Math.max(4, (requestedBars ?? 1) * 4);
          const halfBeat = beatMs / 2;
          for (let b = 0; b < totalBeats; b++) {
            for (let sub = 0; sub < 2; sub++) {
              if (fx.effectAbortToken !== token) return;
              await setVolRatio(1.0);
              await sleep(Math.round(halfBeat * 0.55));
              if (fx.effectAbortToken !== token) return;
              await setVolRatio(0.14);
              await sleep(Math.round(halfBeat * 0.45));
            }
          }
          if (fx.effectAbortToken === token) {
            await Promise.all([setVolRatio(1.0), synthKeyTunedSubImpact(rootSubHz, 0.75)]);
            await sleep(Math.round(beatMs * 2));
          }
        } else if (effectName === 'telephone_megaphone') {
          // Vocal isolator build -> Beat-1 key-tuned drop (manual request)
          const megaMs = Math.max(800, buildDurationMs - Math.round(beatMs * 0.4));
          await setEqCurve([-12.0, -11.5, -2.0, 10.0, 8.5, -11.5], true);
          await synthAirFilterSweep(megaMs / 1000, []);
          await sleep(megaMs);
          if (fx.effectAbortToken !== token) return;
          await setVolRatio(0.30);
          await sleep(Math.round(beatMs * 0.4));
          if (fx.effectAbortToken !== token) return;
          await Promise.all([
            synthKeyTunedSubImpact(rootSubHz, 0.85),
            setVolRatio(1.0),
            setEqCurve([10.0, 7.5, -2.0, 1.0, 3.5, 5.0], true),
          ]);
          await sleep(Math.round(beatMs * 3));
        } else if (effectName === 'airhorn') {
          await synthReggaetonAirhorn(beatSec, true);
          await sleep(1200);
        } else if (effectName === 'vinyl_spinback') {
          const rewindTarget = Math.max(0, Math.round(curPos - beatMs * 8));
          await synthVinylSpinback(0.75);
          await setVolRatio(0.12);
          await sleep(740);
          if (fx.effectAbortToken !== token) return;
          await player.seekTo(rewindTarget).catch(() => undefined);
          await Promise.all([setVolRatio(1.0), synthKeyTunedSubImpact(rootSubHz, 0.85)]);
          await sleep(Math.round(beatMs * 2));
        } else if (effectName === 'dub_siren') {
          await synthDubSiren(Math.min(2.2, beatSec * 4), beatSec);
          await sleep(Math.round(beatMs * 4));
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
      abortWebAudioVoices();
      fx.activeEffect = null;
      fx.activeTrackPlan = null;
      await restoreRestingAudio();
      return fx.getStatus();
    }

    await ensureWebAudio();
    const initSt = getActiveState();
    fx.scopedPlaylistUri = opts.playlistUri || initSt?.contextUri || null;
    fx.autopilotEnabled = true;
    fx.intensity = intensity;
    fx.clubBoostEnabled = opts.clubBoost !== false;
    fx.activeTrackPlan = null;
    await restoreRestingAudio();

    if (fx.scopedPlaylistUri) {
      await fx.cachePlaylistExits(fx.scopedPlaylistUri);
    }

    if (initSt?.trackUri && (!fx.scopedPlaylistUri || initSt.contextUri === fx.scopedPlaylistUri)) {
      fx.activeTrackPlan = await buildTrackCuePlan(initSt);
    }

    // 60ms high-precision lookahead watcher: STRICTLY scoped to fx.scopedPlaylistUri & local Mac playback!
    fx.autopilotTimer = setInterval(async () => {
      if (!fx.autopilotEnabled || fx.activeEffect) return;

      // Safety Guard 1: Never hijack Spotify Connect playback on another device (e.g. iPhone)!
      const activeDev = connectDevices?.getActiveDevice?.();
      if (activeDev && activeDev.isLocal === false) {
        await fx.stopAll();
        return;
      }

      const st = getActiveState();
      if (!st || st.isPaused || !st.trackUri) return;

      // Safety Guard 2: Auto-disarm the instant the user switches away from the party playlist!
      if (fx.scopedPlaylistUri && st.contextUri && st.contextUri !== fx.scopedPlaylistUri) {
        await fx.stopAll();
        return;
      }

      // Analyze new track immediately when song changes
      if (!fx.activeTrackPlan || fx.activeTrackPlan.trackUri !== st.trackUri) {
        if (fx.analyzingUri === st.trackUri) return;
        fx.analyzingUri = st.trackUri;
        try {
          fx.activeTrackPlan = await buildTrackCuePlan(st);
        } finally {
          fx.analyzingUri = null;
        }
        return;
      }

      // Check if playhead was rewound (re-arm future cues)
      for (const cue of fx.activeTrackPlan.cues) {
        if (cue.fired && st.posMs < cue.buildStartMs - 1500) {
          cue.fired = false;
        }
      }

      // Check if playhead just crossed a pre-mapped bar downbeat leading into a real chorus drop!
      for (const cue of fx.activeTrackPlan.cues) {
        if (cue.fired) continue;
        const triggerMs = cue.assignedEffect === 'beat_loop_roll' ? cue.oneBarStartMs : cue.buildStartMs;
        if (st.posMs >= triggerMs - 45 && st.posMs <= triggerMs + 240) {
          cue.fired = true;
          await fx.runEffect(cue.assignedEffect, cue.assignedEffect === 'beat_loop_roll' ? 1 : 2, {
            startMs: triggerMs,
            dropMs: cue.dropMs,
          }).catch(() => undefined);
          break;
        }
        if (st.posMs > cue.dropMs) {
          cue.fired = true;
        }
      }
    }, 60);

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
    abortWebAudioVoices();
    fx.activeEffect = null;
    fx.activeTrackPlan = null;
    await restoreRestingAudio();
  };

  fx.getStatus = async () => {
    const st = getActiveState();
    if (st?.trackUri && (!fx.activeTrackPlan || fx.activeTrackPlan.trackUri !== st.trackUri)) {
      const a = await analyzeTrack(st.trackUri);
      fx.currentBpm = a?.bpm ?? fx.currentBpm;
      fx.trackRootKey = a?.rootKey ?? fx.trackRootKey;
    }
    return {
      autopilotEnabled: fx.autopilotEnabled,
      intensity: fx.intensity,
      clubBoostEnabled: fx.clubBoostEnabled,
      activeEffect: fx.activeEffect,
      currentBpm: fx.currentBpm,
      trackRootKey: fx.trackRootKey,
      upcomingCues: fx.activeTrackPlan?.cues ?? [],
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

  async getTrackStructures(trackUris: string[]): Promise<Map<string, TrackStructure>> {
    const uniqueUris = [...new Set(trackUris.filter((u) => u.startsWith('spotify:track:')))];
    if (uniqueUris.length === 0) return new Map();

    const rawList = await this.cdp.evaluate<
      Array<{
        uri: string;
        exactBpm: number | null;
        camelotKey: string | null;
        bars: Array<{
          barIndex: number;
          startMs: number;
          endMs: number;
          low: number;
          mid: number;
          high: number;
          energy: number;
        }>;
      }>,
      { uris: string[] }
    >(
      `
      ${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
      const { MetadataExtensions } = getSpotifyRuntime();
      if (!MetadataExtensions || typeof MetadataExtensions.fetch !== 'function') {
        return [];
      }
      const out = [];
      for (let i = 0; i < input.uris.length; i += 30) {
        const batch = input.uris.slice(i, i + 30);
        const resp = await MetadataExtensions.fetch(...batch.map((u) => [u, 217, 222, 237]));
        for (const u of batch) {
          const d = resp?.[u] || {};
          const rawBpm = d[222]?.bpm;
          const exactBpm = typeof rawBpm === 'number' && Number.isFinite(rawBpm) && rawBpm > 0 ? rawBpm : null;
          const camelotKey = d[222]?.key?.camelotKey?.value ?? null;
          const beats = d[217]?.beats ?? [];
          const dbs = beats.filter((b) => b.value === 1);
          const wf = d[237];
          const winMs = wf?.sampleWindowSizeMs || 20;
          const bars = [];
          if (dbs.length > 2) {
            for (let bIdx = 0; bIdx < dbs.length - 1; bIdx++) {
              const startMs = Math.round(dbs[bIdx].time * 1000);
              const endMs = Math.round(dbs[bIdx + 1].time * 1000);
              let low = 0, mid = 0, high = 0;
              if (wf?.lows?.length) {
                const s0 = Math.max(0, Math.floor(startMs / winMs));
                const s1 = Math.min(wf.lows.length, Math.ceil(endMs / winMs));
                const n = Math.max(1, s1 - s0);
                for (let s = s0; s < s1; s++) {
                  low += wf.lows[s];
                  mid += wf.mids[s];
                  high += wf.highs[s];
                }
                low /= n; mid /= n; high /= n;
              }
              bars.push({
                barIndex: bIdx,
                startMs,
                endMs,
                low: Number(low.toFixed(1)),
                mid: Number(mid.toFixed(1)),
                high: Number(high.toFixed(1)),
                energy: Number((low * 1.4 + mid + high * 0.8).toFixed(1)),
              });
            }
          }
          out.push({ uri: u, exactBpm, camelotKey, bars });
        }
      }
      return out;
      `,
      { uris: uniqueUris },
      45_000,
    );

    const map = new Map<string, TrackStructure>();
    for (const item of rawList ?? []) {
      map.set(item.uri, {
        ...item,
        camelotKey: asCamelotCode(item.camelotKey),
      });
    }
    return map;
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
          case 'play':
            if (PlayerAPI.getState?.()?.isPaused) await PlayerAPI.resume();
            break;
          case 'pause':
            if (!PlayerAPI.getState?.()?.isPaused) await PlayerAPI.pause();
            break;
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
