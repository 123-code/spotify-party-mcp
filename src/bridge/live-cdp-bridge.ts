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
 * In-client Hybrid Mid-Song DJ FX Engine v3 installed onto `globalThis.__spotifyPartyFx`.
 * Combines 3 real-time audio engines directly inside Spotify's Chromium renderer (48kHz / ~5ms):
 *  1. WebAudio Festival Synth & Sampler Deck (white-noise filter risers, accelerating 909 snare rolls,
 *     808 sub-bass impact booms, stereo crash washes, triple-tap reggaeton airhorns w/ BPM ping-pong delay,
 *     dub sirens, and turntable vinyl spinbacks) routed straight to Spotify's audio output.
 *  2. 1ms CDJ Beat-Repeat Audio Looper (`PlayerAPI.seekTo`) physically stuttering the playing track's vocals/beat.
 *  3. Atomic 6-Band DSP EQ (`EqualizerAPI`) + Hard Chopper / Fake-Out Silence Volume Envelopes (`PlaybackAPI`).
 */
const ENSURE_PARTY_FX_ENGINE_SNIPPET = `
${RESOLVE_SPOTIFY_RUNTIME_SNIPPET}
const ensurePartyFxEngine = async () => {
  const rt = getSpotifyRuntime();
  if (globalThis.__spotifyPartyFx && globalThis.__spotifyPartyFx.version === 3) {
    return globalThis.__spotifyPartyFx;
  }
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

  const CLUB_CURVE = [5.5, 3.8, -1.8, 0.5, 2.8, 4.2];
  const FLAT_CURVE = [0, 0, 0, 0, 0, 0];

  const initialVol = await playback.getVolume().catch(() => 1);

  // --- WebAudio 48kHz DJ FX Synthesizer & Master Limiter Bus ---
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
      comp.threshold.value = -5;
      comp.knee.value = 6;
      comp.ratio.value = 14;
      comp.attack.value = 0.002;
      comp.release.value = 0.12;

      masterBus = audioCtx.createGain();
      masterBus.gain.value = 0.78;

      voiceBus = audioCtx.createGain();
      voiceBus.gain.value = 1.0;

      voiceBus.connect(comp);
      comp.connect(masterBus);
      masterBus.connect(audioCtx.destination);

      // Reusable 2.5s stereo white-noise buffer
      const sr = audioCtx.sampleRate;
      const len = Math.floor(sr * 2.5);
      noiseBuf = audioCtx.createBuffer(2, len, sr);
      for (let ch = 0; ch < 2; ch++) {
        const data = noiseBuf.getChannelData(ch);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }

      // Warm analog soft-clip waveshaper curve
      softClipCurve = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const x = (i * 2) / 512 - 1;
        softClipCurve[i] = Math.tanh(x * 2.4);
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

      // Re-create clean voiceBus feeding existing compressor chain
      const comp = audioCtx.createDynamicsCompressor();
      comp.threshold.value = -5;
      comp.knee.value = 6;
      comp.ratio.value = 14;
      comp.attack.value = 0.002;
      comp.release.value = 0.12;
      voiceBus = audioCtx.createGain();
      voiceBus.gain.value = 1.0;
      voiceBus.connect(comp);
      comp.connect(masterBus);
    } catch {}
  };

  // Synth Primitive 1: Chest-rattling 808 Sub-Bass Impact Boom + Stereo Crash Shimmer
  const synth808DropImpact = async (intensity = 1.0) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.005;

    // 808 pitch-diving sub boom (148Hz -> 40Hz)
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(148, t0);
    osc.frequency.exponentialRampToValueAtTime(48, t0 + 0.14);
    osc.frequency.exponentialRampToValueAtTime(38, t0 + 0.85);

    const shaper = ctx.createWaveShaper();
    shaper.curve = softClipCurve;

    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.001, t0);
    subGain.gain.linearRampToValueAtTime(0.95 * intensity, t0 + 0.012);
    subGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.9);

    osc.connect(shaper).connect(subGain).connect(out);
    osc.start(t0);
    osc.stop(t0 + 0.95);

    // Stereo crash cymbal / white-noise impact wash
    const crash = ctx.createBufferSource();
    crash.buffer = noiseBuf;
    crash.loop = true;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(4200, t0);
    hp.frequency.exponentialRampToValueAtTime(7500, t0 + 1.2);

    const crashGain = ctx.createGain();
    crashGain.gain.setValueAtTime(0.45 * intensity, t0);
    crashGain.gain.exponentialRampToValueAtTime(0.001, t0 + 1.25);

    crash.connect(hp).connect(crashGain).connect(out);
    crash.start(t0);
    crash.stop(t0 + 1.3);
  };

  // Synth Primitive 2: Punchy 909 DJ Build Snare / Clap hit scheduled at exact ctx time
  const schedule909Snare = (ctx, out, atTime, velocity = 0.7, pitchScale = 1.0) => {
    const body = ctx.createOscillator();
    body.type = 'triangle';
    body.frequency.setValueAtTime(195 * pitchScale, atTime);
    body.frequency.exponentialRampToValueAtTime(98 * pitchScale, atTime + 0.085);

    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(0.55 * velocity, atTime);
    bodyGain.gain.exponentialRampToValueAtTime(0.001, atTime + 0.1);
    body.connect(bodyGain).connect(out);
    body.start(atTime);
    body.stop(atTime + 0.11);

    const snap = ctx.createBufferSource();
    snap.buffer = noiseBuf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2300 * pitchScale, atTime);
    bp.Q.value = 1.15;

    const snapGain = ctx.createGain();
    snapGain.gain.setValueAtTime(0.62 * velocity, atTime);
    snapGain.gain.exponentialRampToValueAtTime(0.001, atTime + 0.13);
    snap.connect(bp).connect(snapGain).connect(out);
    snap.start(atTime, Math.random() * 0.5);
    snap.stop(atTime + 0.14);
  };

  // Synth Primitive 3: Festival White-Noise Resonant Riser + Dual-Saw Pitch Riser + 909 Snare Roll
  const synthFestivalRiserAndRoll = async (durationSec, beatSec, withSnareRoll = true) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const tEnd = t0 + durationSec;

    // Resonant sweeping noise riser (240Hz -> 10,500Hz)
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 5.5;
    bp.frequency.setValueAtTime(240, t0);
    bp.frequency.exponentialRampToValueAtTime(10500, tEnd);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.03, t0);
    nGain.gain.exponentialRampToValueAtTime(0.58, tEnd - 0.05);
    nGain.gain.linearRampToValueAtTime(0.001, tEnd + 0.02);

    noise.connect(bp).connect(nGain).connect(out);
    noise.start(t0);
    noise.stop(tEnd + 0.05);

    // Stereo detuned dual-sawtooth pitch riser (130Hz -> 780Hz)
    [-10, 10].forEach((detuneCents, idx) => {
      const saw = ctx.createOscillator();
      saw.type = 'sawtooth';
      saw.detune.value = detuneCents;
      saw.frequency.setValueAtTime(130, t0);
      saw.frequency.exponentialRampToValueAtTime(780, tEnd);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(700, t0);
      lp.frequency.exponentialRampToValueAtTime(5200, tEnd);

      const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
      if (pan) pan.pan.value = idx === 0 ? -0.6 : 0.6;

      const sGain = ctx.createGain();
      sGain.gain.setValueAtTime(0.01, t0);
      sGain.gain.exponentialRampToValueAtTime(0.18, tEnd - 0.05);
      sGain.gain.linearRampToValueAtTime(0.0001, tEnd + 0.02);

      if (pan) saw.connect(lp).connect(pan).connect(sGain).connect(out);
      else saw.connect(lp).connect(sGain).connect(out);
      saw.start(t0);
      saw.stop(tEnd + 0.05);
    });

    // Accelerating 909 Snare Build Roll (1/2 -> 1/4 -> 1/8 -> 1/16 notes!)
    if (withSnareRoll) {
      let cur = t0;
      while (cur < tEnd - 0.06) {
        const prog = (cur - t0) / durationSec;
        const step =
          prog < 0.4 ? beatSec * 0.5 :
          prog < 0.72 ? beatSec * 0.25 :
          prog < 0.9 ? beatSec * 0.125 :
          beatSec * 0.0625;
        const vel = 0.35 + prog * 0.65;
        const pitch = 1.0 + prog * 0.45;
        schedule909Snare(ctx, out, cur, vel, pitch);
        cur += Math.max(0.045, step);
      }
    }
  };

  // Synth Primitive 4: Classic Triple-Tap Reggaeton / Dancehall DJ Airhorn + Stereo Dub Delay!
  const synthReggaetonAirhorn = async (beatSec, triple = true) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;

    // Stereo ping-pong dotted-8th delay bus
    const dryBus = ctx.createGain();
    dryBus.gain.value = 0.85;
    dryBus.connect(out);

    const delayL = ctx.createDelay(2.0);
    const delayR = ctx.createDelay(2.0);
    const dTime = Math.min(0.65, Math.max(0.16, beatSec * 0.5));
    delayL.delayTime.value = dTime;
    delayR.delayTime.value = dTime;

    const fbL = ctx.createGain();
    const fbR = ctx.createGain();
    fbL.gain.value = 0.38;
    fbR.gain.value = 0.38;

    const eqDelay = ctx.createBiquadFilter();
    eqDelay.type = 'bandpass';
    eqDelay.frequency.value = 1800;
    eqDelay.Q.value = 1.0;

    const panL = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const panR = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (panL) panL.pan.value = -0.75;
    if (panR) panR.pan.value = 0.75;

    dryBus.connect(eqDelay);
    eqDelay.connect(delayL);
    delayL.connect(fbL);
    fbL.connect(delayR);
    delayR.connect(fbR);
    fbR.connect(delayL);

    if (panL && panR) {
      delayL.connect(panL).connect(out);
      delayR.connect(panR).connect(out);
    } else {
      delayL.connect(out);
      delayR.connect(out);
    }

    // Authentic Dancehall/Reggaeton discordant airhorn cluster frequencies
    const hornFreqs = [392.0, 466.16, 554.37, 595.0];
    const blasts = triple
      ? [
          { start: t0, dur: 0.13 },
          { start: t0 + 0.17, dur: 0.13 },
          { start: t0 + 0.34, dur: 0.76 },
        ]
      : [{ start: t0, dur: 0.55 }];

    for (const b of blasts) {
      const hornGain = ctx.createGain();
      hornGain.gain.setValueAtTime(0.001, b.start);
      hornGain.gain.linearRampToValueAtTime(0.42, b.start + 0.015);
      hornGain.gain.setValueAtTime(0.42, b.start + b.dur - 0.04);
      hornGain.gain.exponentialRampToValueAtTime(0.001, b.start + b.dur);

      const shaper = ctx.createWaveShaper();
      shaper.curve = softClipCurve;

      const formant = ctx.createBiquadFilter();
      formant.type = 'bandpass';
      formant.frequency.value = 1650;
      formant.Q.value = 0.9;

      shaper.connect(formant).connect(hornGain).connect(dryBus);

      for (const f of hornFreqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        // Slight brass pitch bend up at attack
        osc.frequency.setValueAtTime(f * 0.96, b.start);
        osc.frequency.exponentialRampToValueAtTime(f, b.start + 0.03);
        osc.connect(shaper);
        osc.start(b.start);
        osc.stop(b.start + b.dur + 0.02);
      }
    }
  };

  // Synth Primitive 5: Turntable Vinyl Backspin / Wheel-Up Rewind Swoosh + Motor Brake
  const synthVinylSpinback = async (durationSec = 0.85) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const tPeak = t0 + durationSec * 0.76;
    const tEnd = t0 + durationSec;

    // Vinyl friction noise swoosh
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 4.2;
    bp.frequency.setValueAtTime(320, t0);
    bp.frequency.exponentialRampToValueAtTime(4800, tPeak);
    bp.frequency.exponentialRampToValueAtTime(140, tEnd);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.05, t0);
    nGain.gain.linearRampToValueAtTime(0.65, tPeak);
    nGain.gain.exponentialRampToValueAtTime(0.001, tEnd);
    noise.connect(bp).connect(nGain).connect(out);
    noise.start(t0);
    noise.stop(tEnd + 0.03);

    // Harmonic record-chirp pitch spin
    const chirp = ctx.createOscillator();
    chirp.type = 'sawtooth';
    chirp.frequency.setValueAtTime(190, t0);
    chirp.frequency.exponentialRampToValueAtTime(1550, tPeak);
    chirp.frequency.exponentialRampToValueAtTime(55, tEnd);

    const cFilter = ctx.createBiquadFilter();
    cFilter.type = 'bandpass';
    cFilter.frequency.value = 1100;
    cFilter.Q.value = 2.2;

    const cGain = ctx.createGain();
    cGain.gain.setValueAtTime(0.02, t0);
    cGain.gain.linearRampToValueAtTime(0.32, tPeak);
    cGain.gain.exponentialRampToValueAtTime(0.001, tEnd);
    chirp.connect(cFilter).connect(cGain).connect(out);
    chirp.start(t0);
    chirp.stop(tEnd + 0.03);
  };

  // Synth Primitive 6: Sound-System Pitch-LFO Dub Laser Siren + Stereo Echo
  const synthDubSiren = async (durationSec, beatSec) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.01;
    const tEnd = t0 + durationSec;

    const carrier = ctx.createOscillator();
    carrier.type = 'square';
    carrier.frequency.setValueAtTime(660, t0);

    const lfo = ctx.createOscillator();
    lfo.type = 'triangle';
    lfo.frequency.setValueAtTime(5.5, t0);
    lfo.frequency.linearRampToValueAtTime(12.0, tEnd);

    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 260;
    lfo.connect(lfoDepth).connect(carrier.frequency);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 2.4;

    const delay = ctx.createDelay(1.5);
    delay.delayTime.value = Math.min(0.55, Math.max(0.15, beatSec * 0.5));
    const fb = ctx.createGain();
    fb.gain.value = 0.45;
    delay.connect(fb).connect(delay);

    const sGain = ctx.createGain();
    sGain.gain.setValueAtTime(0.01, t0);
    sGain.gain.linearRampToValueAtTime(0.34, t0 + 0.04);
    sGain.gain.setValueAtTime(0.32, tEnd - 0.08);
    sGain.gain.exponentialRampToValueAtTime(0.001, tEnd);

    carrier.connect(bp).connect(sGain);
    sGain.connect(out);
    sGain.connect(delay);
    delay.connect(out);

    lfo.start(t0);
    carrier.start(t0);
    lfo.stop(tEnd + 0.04);
    carrier.stop(tEnd + 0.04);
  };

  // Synth Primitive 7: Crisp Metallic Chopper Gate Tick
  const synthGateStab = async (pitchHz = 880) => {
    const wa = await ensureWebAudio();
    if (!wa) return;
    const { ctx, out } = wa;
    const t0 = ctx.currentTime + 0.003;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(pitchHz, t0);
    osc.frequency.exponentialRampToValueAtTime(pitchHz * 0.45, t0 + 0.065);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.28, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.07);
    osc.connect(g).connect(out);
    osc.start(t0);
    osc.stop(t0 + 0.075);
  };

  const fx = {
    version: 3,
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
    const v = Math.max(0.02, Math.min(1, fx.baseVolume * ratio));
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
      abortWebAudioVoices();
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
    const beatSec = beatMs / 1000;

    if (!fx.activeEffect) {
      const curVol = await playback.getVolume().catch(() => fx.baseVolume);
      if (typeof curVol === 'number' && curVol > 0.3) fx.baseVolume = curVol;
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
          // FULL FESTIVAL BUILD-UP: WebAudio Noise + Saw Riser + Accelerating 909 Snare Roll
          // + High-Pass Bass Kill + Half-Beat Fake-Out Silence -> 808 Sub-Bass Boom & Crash Slam!
          const buildBeats = Math.max(4, Math.min(8, ((requestedBars ?? 2) * 4)));
          const buildMs = buildBeats * beatMs;
          await synthFestivalRiserAndRoll(buildMs / 1000, beatSec, true);

          const stepMs = 45;
          const steps = Math.max(8, Math.round((buildMs - beatMs * 0.45) / stepMs));
          const highPassTarget = [-12, -12, -7.0, 2.5, 8.0, 10.5];

          for (let i = 0; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const t = i / steps;
            await setEqCurve(lerpCurve(restCurve, highPassTarget, Math.pow(t, 0.75)), true);
            if (t > 0.55) {
              await setVolRatio(1 - ((t - 0.55) / 0.45) * 0.45);
            }
            await sleep(stepMs);
          }

          if (fx.effectAbortToken !== token) return;
          // FAKE-OUT PRE-DROP SILENCE ("HANDS UP!" half-beat mute!)
          await setVolRatio(0.03);
          await sleep(Math.round(beatMs * 0.45));

          if (fx.effectAbortToken !== token) return;
          // BOOM: 808 SUB-BASS IMPACT + CRASH + FULL TRACK SLAM!
          const slamCurve = [11.5, 9.0, -2.5, 1.0, 4.0, 6.0];
          await Promise.all([
            synth808DropImpact(1.0),
            setVolRatio(1.0),
            setEqCurve(slamCurve, true),
          ]);

          await sleep(Math.round(beatMs * 4));
        } else if (effectName === 'beat_loop_roll') {
          // REAL PIONEER CDJ LIVE VOCAL/BEAT LOOP STUTTER ON THE PLAYING SPOTIFY SONG!
          // Loops actual audio via 1ms seekTo: 1-beat x2 -> 1/2-beat x4 -> 1/4-beat x4 -> 808 DROP!
          const snap = getActiveState();
          const anchorMs = Math.max(1000, Math.round(snap?.posMs ?? 20000));
          const totalRollSec = (beatMs * 5) / 1000;
          await synthFestivalRiserAndRoll(totalRollSec, beatSec, false);
          await setEqCurve([-9.0, -7.0, -1.0, 3.5, 6.5, 8.5], true);

          const slices = [
            beatMs, beatMs,
            beatMs * 0.5, beatMs * 0.5, beatMs * 0.5, beatMs * 0.5,
            beatMs * 0.25, beatMs * 0.25, beatMs * 0.25, beatMs * 0.25,
          ];
          for (let i = 0; i < slices.length; i++) {
            if (fx.effectAbortToken !== token) return;
            await player.seekTo(anchorMs).catch(() => undefined);
            await synthGateStab(620 + i * 75);
            await sleep(Math.max(70, Math.round(slices[i])));
          }

          if (fx.effectAbortToken !== token) return;
          // Release loop + 808 Sub-Boom & Crash Drop!
          await Promise.all([
            synth808DropImpact(0.95),
            setVolRatio(1.0),
            setEqCurve([11.0, 8.5, -2.0, 1.0, 4.0, 5.5], true),
          ]);
          await sleep(Math.round(beatMs * 3));
        } else if (effectName === 'airhorn') {
          // CLASSIC TRIPLE-TAP REGGAETON PARTY AIRHORN + STEREO PING-PONG DELAY!
          await setVolRatio(0.66);
          await synthReggaetonAirhorn(beatSec, true);
          await sleep(1150);
          if (fx.effectAbortToken !== token) return;
          await setVolRatio(1.0);
          await sleep(600);
        } else if (effectName === 'vinyl_spinback') {
          // JAMAICAN / QUITO SOUND-SYSTEM "WHEEL UP / PULL UP" TURNTABLE SPINBACK + 2-BAR REWIND + DROP!
          const snap = getActiveState();
          const curPos = snap?.posMs ?? 20000;
          const rewindTarget = Math.max(2000, Math.round(curPos - beatMs * 8));

          await synthVinylSpinback(0.85);
          await setVolRatio(0.18);
          await sleep(220);
          if (fx.effectAbortToken !== token) return;
          await setVolRatio(0.03);
          await sleep(620);

          if (fx.effectAbortToken !== token) return;
          await player.seekTo(rewindTarget).catch(() => undefined);
          await Promise.all([
            synthReggaetonAirhorn(beatSec, false),
            synth808DropImpact(0.9),
            setVolRatio(1.0),
            setEqCurve([11.0, 8.5, -2.0, 1.5, 4.0, 5.5], true),
          ]);
          await sleep(Math.round(beatMs * 3));
        } else if (effectName === 'dub_siren') {
          // PITCH-LFO DUB LASER SIREN + STEREO ECHO BOUNCE!
          const durSec = Math.min(2.6, Math.max(1.4, beatSec * 4));
          await Promise.all([
            setVolRatio(0.74),
            setEqCurve([6.0, 4.0, -3.0, -4.5, 1.5, 5.0], true),
            synthDubSiren(durSec, beatSec),
          ]);
          await sleep(Math.round(durSec * 1000 + 400));
        } else if (effectName === 'filter_sweep') {
          // DEEP UNDERWATER MUFFLE + RESONANT BANDPASS JET WHOOSH -> CRASH OPEN!
          const totalBeats = (requestedBars ?? 2) * 4;
          const totalMs = totalBeats * beatMs;
          await synthFestivalRiserAndRoll(totalMs / 1000, beatSec, false);

          const stepMs = 45;
          const steps = Math.max(12, Math.round(totalMs / stepMs));
          const underwater = [6.5, 4.5, -6.0, -12.0, -12.0, -12.0];
          const midResonance = [2.0, 1.5, 6.5, 9.5, 5.0, -6.0];
          const airCrest = [8.5, 5.5, -1.5, 2.0, 7.0, 10.0];

          for (let i = 0; i <= steps; i++) {
            if (fx.effectAbortToken !== token) return;
            const t = i / steps;
            let curve;
            if (t < 0.45) {
              curve = lerpCurve(underwater, midResonance, t / 0.45);
              await setVolRatio(0.64 + t * 0.35);
            } else if (t < 0.88) {
              curve = lerpCurve(midResonance, airCrest, (t - 0.45) / 0.43);
              await setVolRatio(0.85 + ((t - 0.45) / 0.43) * 0.15);
            } else {
              curve = lerpCurve(airCrest, restCurve, (t - 0.88) / 0.12);
            }
            await setEqCurve(curve, true);
            await sleep(stepMs);
          }
          if (fx.effectAbortToken === token) {
            await synth808DropImpact(0.75);
          }
        } else if (effectName === 'telephone_megaphone') {
          // LO-FI VOCAL MEGAPHONE ISOLATOR + 909 SNARE BUILD -> FAKE-OUT -> 808 BASS SLAM!
          const totalBeats = Math.max(4, (requestedBars ?? 2) * 4);
          const megaMs = (totalBeats - 0.5) * beatMs;
          await setEqCurve([-12.0, -12.0, -2.5, 11.5, 9.5, -12.0], true);
          await setVolRatio(0.82);

          // Schedule accelerating snare roll over second half of megaphone vocal!
          const wa = await ensureWebAudio();
          if (wa) {
            const startRoll = wa.ctx.currentTime + (megaMs * 0.45) / 1000;
            const endRoll = wa.ctx.currentTime + megaMs / 1000;
            let cur = startRoll;
            while (cur < endRoll - 0.04) {
              const p = (cur - startRoll) / Math.max(0.2, endRoll - startRoll);
              const step = p < 0.6 ? beatSec * 0.25 : beatSec * 0.125;
              schedule909Snare(wa.ctx, wa.out, cur, 0.45 + p * 0.5, 1.0 + p * 0.35);
              cur += Math.max(0.05, step);
            }
          }

          await sleep(Math.round(megaMs));
          if (fx.effectAbortToken !== token) return;
          // Half-beat fake-out mute -> 808 Bass Slam!
          await setVolRatio(0.04);
          await sleep(Math.round(beatMs * 0.5));
          if (fx.effectAbortToken !== token) return;

          await Promise.all([
            synth808DropImpact(0.95),
            setVolRatio(1.0),
            setEqCurve([11.0, 8.5, -2.0, 1.5, 3.5, 5.5], true),
          ]);
          await sleep(Math.round(2.5 * beatMs));
        } else if (effectName === 'beat_gate') {
          // HARD 100% <-> 3% RHYTHMIC CHOPPER STUTTER GATE + SYNTH STABS -> 808 DOWNBEAT!
          const totalBeats = Math.max(4, (requestedBars ?? 1) * 4);
          await setEqCurve([4.0, 3.0, -2.0, 3.0, 6.5, 8.0], true);
          const mainBeats = Math.max(2, totalBeats - 1);
          const halfBeat = beatMs / 2;
          for (let b = 0; b < mainBeats; b++) {
            for (let sub = 0; sub < 2; sub++) {
              if (fx.effectAbortToken !== token) return;
              await Promise.all([setVolRatio(1.0), synthGateStab(740 + b * 60 + sub * 40)]);
              await sleep(halfBeat * 0.48);
              if (fx.effectAbortToken !== token) return;
              await setVolRatio(0.03);
              await sleep(halfBeat * 0.52);
            }
          }
          const qtr = beatMs / 4;
          for (let q = 0; q < 4; q++) {
            if (fx.effectAbortToken !== token) return;
            await Promise.all([setVolRatio(1.0), synthGateStab(980 + q * 90)]);
            await sleep(qtr * 0.48);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.03);
            await sleep(qtr * 0.52);
          }
          if (fx.effectAbortToken !== token) return;
          await Promise.all([
            synth808DropImpact(0.85),
            setVolRatio(1.0),
            setEqCurve([10.5, 8.0, -2.0, 1.0, 3.5, 5.0], true),
          ]);
          await sleep(Math.round(beatMs * 2));
        } else if (effectName === 'pump_bounce') {
          // DEEP SIDECHAIN CLUB PUMPING (22% -> 100% every beat) + SUB-KICK REINFORCEMENT!
          const totalBeats = (requestedBars ?? 2) * 4;
          for (let b = 0; b < totalBeats; b++) {
            if (fx.effectAbortToken !== token) return;
            await Promise.all([
              setVolRatio(0.22),
              setEqCurve([11.0, 8.5, -2.0, 1.0, 3.5, 5.5], true),
            ]);
            await sleep(beatMs * 0.22);
            if (fx.effectAbortToken !== token) return;
            await setVolRatio(0.72);
            await sleep(beatMs * 0.23);
            if (fx.effectAbortToken !== token) return;
            await Promise.all([
              setVolRatio(1.0),
              setEqCurve([7.0, 5.0, -1.5, 1.0, 3.0, 4.5], true),
            ]);
            await sleep(beatMs * 0.55);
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
      abortWebAudioVoices();
      fx.activeEffect = null;
      await restoreRestingAudio();
      return fx.getStatus();
    }

    await ensureWebAudio();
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
      club: 28000,
      hype: 17000,
      insane: 10500,
    };
    const rotation =
      intensity === 'club'
        ? ['filter_sweep', 'bass_drop', 'pump_bounce']
        : [
            'bass_drop',
            'beat_loop_roll',
            'airhorn',
            'beat_gate',
            'vinyl_spinback',
            'telephone_megaphone',
            'dub_siren',
            'filter_sweep',
          ];

    fx.autopilotTimer = setInterval(async () => {
      if (!fx.autopilotEnabled || fx.activeEffect) return;
      const st = getActiveState();
      if (!st || st.isPaused) return;

      const exitMs = (st.trackUid && fx.transitionExitCache.get(st.trackUid)) || (st.durMs - 18000);
      // Stay clear of first 6.5s (incoming transition) and 5.5s before outgoing transition
      if (st.posMs < 6500 || st.posMs > exitMs - 5500) return;

      const cooldown = cooldownByIntensity[fx.intensity] || 15000;
      if (Date.now() - fx.lastTriggerMs < cooldown) return;

      const chosen = rotation[fx.cycleIndex % rotation.length];
      fx.cycleIndex++;
      const bars = chosen === 'bass_drop' ? 2 : chosen === 'beat_gate' ? 1 : 2;
      await fx.runEffect(chosen, bars).catch(() => undefined);
    }, 1200);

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
