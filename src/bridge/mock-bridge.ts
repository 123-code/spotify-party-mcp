import { harmonicCost } from '../dj/camelot.js';
import { labelForPresetId, pairKey } from '../dj/planner.js';
import type {
  CamelotCode,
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
import type { SpotifyBridge } from './interface.js';

interface MockPlaylistRecord {
  uri: string;
  name: string;
  canEdit: boolean;
  mixEnabled: boolean;
  folderPath?: string;
  tracks: TrackWithMixData[];
  customTransitions: Map<string, SavedTransition>;
}

const PRESET_CATALOG = [
  { id: 1, type: 1, label: 'Clean EQ Bass Swap (#1)' },
  { id: 19, type: 2, label: 'Filter Sweep Build & Drop (#19)' },
  { id: 20, type: 3, label: 'Echo-Out + Filter Slam (FX) (#20)' },
];

const CATALOG_TRACKS: SearchTrackResult[] = [
  { uri: 'spotify:track:mock_h01', name: 'One More Time', artists: ['Daft Punk'], durationMs: 320_000, bpm: 123, camelotKey: '10B' },
  { uri: 'spotify:track:mock_h02', name: 'Losing It', artists: ['FISHER'], durationMs: 248_000, bpm: 125, camelotKey: '6A' },
  { uri: 'spotify:track:mock_h03', name: 'Cola', artists: ['CamelPhat', 'Elderbrook'], durationMs: 235_000, bpm: 122, camelotKey: '9A' },
  { uri: 'spotify:track:mock_h04', name: 'Around the World', artists: ['Daft Punk'], durationMs: 429_000, bpm: 121, camelotKey: '8A' },
  { uri: 'spotify:track:mock_h05', name: 'Rumble', artists: ['Skrillex', 'Fred again..', 'Flowdan'], durationMs: 146_000, bpm: 140, camelotKey: '4A' },
  { uri: 'spotify:track:mock_h06', name: 'Delilah (pull me out of this)', artists: ['Fred again..'], durationMs: 250_000, bpm: 134, camelotKey: '7A' },
  { uri: 'spotify:track:mock_h07', name: 'Miracle Maker', artists: ['Dom Dolla', 'Clementine Douglas'], durationMs: 187_000, bpm: 128, camelotKey: '8A' },
  { uri: 'spotify:track:mock_h08', name: 'Rhyme Dust', artists: ['MK', 'Dom Dolla'], durationMs: 181_000, bpm: 128, camelotKey: '9A' },
  { uri: 'spotify:track:mock_h09', name: 'Where You Are', artists: ['John Summit', 'Hayla'], durationMs: 235_000, bpm: 126, camelotKey: '8A' },
  { uri: 'spotify:track:mock_h10', name: 'Shiver', artists: ['John Summit', 'Hayla'], durationMs: 211_000, bpm: 128, camelotKey: '7A' },
  { uri: 'spotify:track:mock_h11', name: 'Latch', artists: ['Disclosure', 'Sam Smith'], durationMs: 255_000, bpm: 122, camelotKey: '10A' },
  { uri: 'spotify:track:mock_h12', name: 'You & Me (Flume Remix)', artists: ['Disclosure', 'Eliza Doolittle'], durationMs: 282_000, bpm: 118, camelotKey: '9A' },
  { uri: 'spotify:track:mock_r01', name: 'Midnight City', artists: ['M83'], durationMs: 243_000, bpm: 105, camelotKey: '9B' },
  { uri: 'spotify:track:mock_r02', name: 'Get Lucky', artists: ['Daft Punk', 'Pharrell Williams'], durationMs: 248_000, bpm: 116, camelotKey: '10A' },
  { uri: 'spotify:track:mock_r03', name: 'Lady (Hear Me Tonight)', artists: ['Modjo'], durationMs: 307_000, bpm: 126, camelotKey: '11A' },
  { uri: 'spotify:track:mock_r04', name: 'Music Sounds Better With You', artists: ['Stardust'], durationMs: 261_000, bpm: 124, camelotKey: '11A' },
  { uri: 'spotify:track:mock_r05', name: 'Sunset Lover', artists: ['Petit Biscuit'], durationMs: 237_000, bpm: 91, camelotKey: '11B' },
  { uri: 'spotify:track:mock_r06', name: 'Tadow', artists: ['Masego', 'FKJ'], durationMs: 301_000, bpm: 122, camelotKey: '12A' },
  { uri: 'spotify:track:mock_l01', name: 'Tití Me Preguntó', artists: ['Bad Bunny'], durationMs: 243_000, bpm: 107, camelotKey: '5A' },
  { uri: 'spotify:track:mock_l02', name: 'Pepas', artists: ['Farruko'], durationMs: 287_000, bpm: 130, camelotKey: '5A' },
  { uri: 'spotify:track:mock_l03', name: 'El Apagón', artists: ['Bad Bunny'], durationMs: 201_000, bpm: 124, camelotKey: '6A' },
  { uri: 'spotify:track:mock_l04', name: 'DÁKITI', artists: ['Bad Bunny', 'Jhayco'], durationMs: 205_000, bpm: 110, camelotKey: '8A' },
  { uri: 'spotify:track:mock_l05', name: 'Baila Conmigo', artists: ['Dayvi', 'Víctor Cárdenas'], durationMs: 194_000, bpm: 128, camelotKey: '7A' },
  { uri: 'spotify:track:mock_l06', name: 'Despechá', artists: ['ROSALÍA'], durationMs: 157_000, bpm: 130, camelotKey: '6A' },
];

export class MockSpotifyBridge implements SpotifyBridge {
  private playlists = new Map<string, MockPlaylistRecord>();
  private trackLookup = new Map<string, SearchTrackResult>();
  private uidCounter = 1;
  private playlistCounter = 100;

  private playback: {
    isPlaying: boolean;
    contextUri: string | null;
    currentIndex: number;
    positionMs: number;
    startedAtMs: number;
  } = {
    isPlaying: false,
    contextUri: null,
    currentIndex: 0,
    positionMs: 0,
    startedAtMs: Date.now(),
  };

  private fxState: PartyFxStatus = {
    autopilotEnabled: false,
    intensity: 'off',
    clubBoostEnabled: false,
    activeEffect: null,
    currentBpm: 124,
    effectsTriggeredCount: 0,
    lastEffect: null,
    eqBandsDb: { '60Hz': 0, '150Hz': 0, '400Hz': 0, '1kHz': 0, '2.4kHz': 0, '15kHz': 0 },
    baseVolume: 1,
  };

  constructor() {
    for (const track of CATALOG_TRACKS) {
      this.trackLookup.set(track.uri, track);
    }

    this.seedPlaylist(
      'spotify:playlist:mock_house_party',
      'Friday House Party',
      [
        'spotify:track:mock_h08',
        'spotify:track:mock_h12',
        'spotify:track:mock_h01',
        'spotify:track:mock_h07',
        'spotify:track:mock_h03',
        'spotify:track:mock_h11',
        'spotify:track:mock_h09',
        'spotify:track:mock_h04',
        'spotify:track:mock_h10',
        'spotify:track:mock_h02',
      ],
      'Parties',
    );

    this.seedPlaylist(
      'spotify:playlist:mock_rooftop',
      'Rooftop Sunset',
      [
        'spotify:track:mock_r05',
        'spotify:track:mock_r03',
        'spotify:track:mock_r01',
        'spotify:track:mock_r02',
        'spotify:track:mock_r06',
        'spotify:track:mock_r04',
      ],
      'Vibes',
    );

    this.seedPlaylist(
      'spotify:playlist:mock_latin_club',
      'Late Night Latin & Club',
      [
        'spotify:track:mock_l01',
        'spotify:track:mock_l02',
        'spotify:track:mock_l04',
        'spotify:track:mock_l03',
        'spotify:track:mock_l06',
        'spotify:track:mock_l05',
      ],
      'Parties',
    );
  }

  private nextUid(): string {
    return `uid_${String(this.uidCounter++).padStart(4, '0')}`;
  }

  private toRow(uri: string): TrackWithMixData {
    const found = this.trackLookup.get(uri);
    if (!found) {
      return {
        uri,
        uid: this.nextUid(),
        name: `Track ${uri.slice(-6)}`,
        artists: ['Unknown Artist'],
        durationMs: 210_000,
        bpm: 124,
        camelotKey: '8A',
        speed: 1,
      };
    }
    return {
      ...found,
      uid: this.nextUid(),
      speed: 1,
    };
  }

  private seedPlaylist(uri: string, name: string, trackUris: string[], folderPath?: string): void {
    this.playlists.set(uri, {
      uri,
      name,
      canEdit: true,
      mixEnabled: false,
      folderPath,
      tracks: trackUris.map((u) => this.toRow(u)),
      customTransitions: new Map(),
    });
  }

  async health(): Promise<HealthStatus> {
    return {
      mode: 'mock',
      connected: true,
      spicetifyReady: true,
      mixingApiReady: true,
      message:
        'Running in MOCK dry-run mode (3 sample party playlists + simulated live FX engine loaded).',
    };
  }

  async listPlaylists(query?: string): Promise<PlaylistSummary[]> {
    const q = (query ?? '').trim().toLowerCase();
    return [...this.playlists.values()]
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .map((p) => ({
        uri: p.uri,
        name: p.name,
        canAdd: p.canEdit,
        folderPath: p.folderPath,
      }));
  }

  async getPlaylistTracks(playlistUri: string): Promise<PlaylistDetails> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    return {
      uri: p.uri,
      name: p.name,
      mixEnabled: p.mixEnabled,
      canEdit: p.canEdit,
      tracks: p.tracks.map((t) => ({ ...t })),
    };
  }

  async getTrackStructures(trackUris: string[]): Promise<Map<string, TrackStructure>> {
    const map = new Map<string, TrackStructure>();
    for (const uri of new Set(trackUris)) {
      const t = this.trackLookup.get(uri);
      const bpm = t?.bpm ?? 124;
      const durMs = t?.durationMs ?? 210_000;
      const barMs = (60_000 / bpm) * 4;
      const count = Math.max(16, Math.floor(durMs / barMs));
      const bars = [];
      for (let b = 0; b < count; b++) {
        const isIntro = b < 8;
        const isChorus = (b >= 8 && b < 24) || (b >= 32 && b < 48);
        const low = isIntro ? 14 : isChorus ? 56 : 38;
        const mid = isIntro ? 25 : isChorus ? 62 : 45;
        const high = isIntro ? 18 : isChorus ? 48 : 34;
        bars.push({
          barIndex: b,
          startMs: Math.round(b * barMs),
          endMs: Math.round((b + 1) * barMs),
          low,
          mid,
          high,
          energy: Number((low * 1.4 + mid + high * 0.8).toFixed(1)),
        });
      }
      map.set(uri, {
        uri,
        exactBpm: bpm,
        camelotKey: t?.camelotKey ?? '8A',
        bars,
      });
    }
    return map;
  }

  async clonePlaylist(sourceUri: string, newName: string, orderedTrackUris?: string[]): Promise<string> {
    const src = this.playlists.get(sourceUri);
    if (!src) throw new Error(`Mock playlist not found: ${sourceUri}`);
    const newUri = `spotify:playlist:mock_party_${this.playlistCounter++}`;
    const uris = orderedTrackUris ?? src.tracks.map((t) => t.uri);
    this.playlists.set(newUri, {
      uri: newUri,
      name: newName,
      canEdit: true,
      mixEnabled: false,
      folderPath: src.folderPath,
      tracks: uris.map((u) => this.toRow(u)),
      customTransitions: new Map(),
    });
    return newUri;
  }

  async reorderPlaylist(playlistUri: string, orderedTrackUids: string[]): Promise<TrackWithMixData[]> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    const byUid = new Map(p.tracks.map((t) => [t.uid, t]));
    const nextTracks: TrackWithMixData[] = [];
    for (const uid of orderedTrackUids) {
      const row = byUid.get(uid);
      if (row) {
        nextTracks.push(row);
        byUid.delete(uid);
      }
    }
    for (const remaining of byUid.values()) {
      nextTracks.push(remaining);
    }
    p.tracks = nextTracks;
    return p.tracks.map((t) => ({ ...t }));
  }

  async addTracksToPlaylist(
    playlistUri: string,
    trackUris: string[],
    insertAfterUid?: string,
  ): Promise<TrackWithMixData[]> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    const added = trackUris.map((u) => this.toRow(u));
    if (insertAfterUid) {
      const idx = p.tracks.findIndex((t) => t.uid === insertAfterUid);
      if (idx >= 0) {
        p.tracks.splice(idx + 1, 0, ...added);
        return p.tracks.map((t) => ({ ...t }));
      }
    }
    p.tracks.push(...added);
    return p.tracks.map((t) => ({ ...t }));
  }

  async searchTracks(query: string, limit = 8): Promise<SearchTrackResult[]> {
    const q = query.trim().toLowerCase();
    const matches = CATALOG_TRACKS.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.artists.some((a) => a.toLowerCase().includes(q)),
    );
    return (matches.length ? matches : CATALOG_TRACKS).slice(0, limit);
  }

  async setMixMode(playlistUri: string, enabled: boolean): Promise<boolean> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    p.mixEnabled = enabled;
    return p.mixEnabled;
  }

  private computeCandidatesForPair(aUri: string, bUri: string): TransitionCandidate[] {
    const a = this.trackLookup.get(aUri);
    const b = this.trackLookup.get(bUri);
    const bpmA = a?.bpm ?? 124;
    const bpmB = b?.bpm ?? 124;
    const durA = a?.durationMs ?? 210_000;
    const keyA = (a?.camelotKey ?? '8A') as CamelotCode;
    const keyB = (b?.camelotKey ?? '8A') as CamelotCode;

    const ratio = Math.abs(bpmB - bpmA) / Math.min(bpmA, bpmB);
    const hCost = harmonicCost(keyA, keyB);
    const canBeatmatch = ratio <= 0.08;

    const msPerBeat = 60_000 / bpmA;
    const msPerBar = msPerBeat * 4;

    if (!canBeatmatch) {
      return [
        {
          overlap: {
            startAMs: Math.max(0, durA - 12_000),
            startBMs: 2_000,
            durationMs: 5_000,
            isBeatmatched: false,
          },
          computedScore: 1.6,
          rankedPresets: [{ preset: PRESET_CATALOG[2], computedScore: 1.6 }],
        },
      ];
    }

    const baseScore = Math.max(2.1, 3.92 - ratio * 9.5 - hCost * 0.14);
    const barsOptions: Array<{ bars: 16 | 8 | 4 | 2; scoreOffset: number; introBars: number; outroPadBars: number }> = [
      { bars: 8, scoreOffset: 0.0, introBars: 4, outroPadBars: 14 },
      { bars: 16, scoreOffset: durA > 210_000 ? -0.12 : -0.65, introBars: 0, outroPadBars: 22 },
      { bars: 4, scoreOffset: -0.15, introBars: 8, outroPadBars: 12 },
      { bars: 2, scoreOffset: -0.1, introBars: 8, outroPadBars: 8 },
    ];

    return barsOptions
      .map(({ bars, scoreOffset, introBars, outroPadBars }) => {
        const durationMs = Math.round(bars * msPerBar);
        const startAMs = Math.max(15_000, Math.round(durA - outroPadBars * msPerBar));
        const startBMs = Math.round(introBars * msPerBar);
        const score = Number(Math.max(1.8, Math.min(3.98, baseScore + scoreOffset)).toFixed(2));
        const orderedPresets =
          bars <= 4
            ? [PRESET_CATALOG[2], PRESET_CATALOG[1], PRESET_CATALOG[0]]
            : [PRESET_CATALOG[0], PRESET_CATALOG[1], PRESET_CATALOG[2]];

        return {
          overlap: {
            startAMs,
            startBMs,
            durationMs,
            durationBars: bars,
            isBeatmatched: true,
          },
          computedScore: score,
          rankedPresets: orderedPresets.map((preset, idx) => ({
            preset,
            computedScore: Number(Math.max(1, score - idx * 0.18).toFixed(2)),
          })),
        };
      })
      .sort((x, y) => y.computedScore - x.computedScore);
  }

  async getTransitionCandidates(
    pairs: Array<{ aUri: string; bUri: string; speedA?: number; speedB?: number }>,
  ): Promise<Map<string, TransitionCandidate[]>> {
    const map = new Map<string, TransitionCandidate[]>();
    for (const pair of pairs) {
      map.set(pairKey(pair.aUri, pair.bUri), this.computeCandidatesForPair(pair.aUri, pair.bUri));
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
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    const presetRank = options?.presetRank ?? 0;
    const presets = candidate.rankedPresets ?? [];
    let preset =
      presets[Math.min(Math.max(0, presetRank), Math.max(0, presets.length - 1))]?.preset ??
      PRESET_CATALOG[0];

    if (typeof options?.overridePresetId === 'number') {
      preset = {
        id: options.overridePresetId,
        type: 3,
        label: labelForPresetId(options.overridePresetId),
      };
    }

    const saved: SavedTransition = {
      fromTrackUri: fromRow.uri,
      fromTrackUid: fromRow.uid,
      toTrackUri: toRow.uri,
      toTrackUid: toRow.uid,
      overlap: { ...candidate.overlap },
      preset,
      isCustom: true,
    };
    p.customTransitions.set(fromRow.uid, saved);
    return saved;
  }

  async resetTransition(playlistUri: string, fromRow: { uri: string; uid: string }): Promise<void> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    p.customTransitions.delete(fromRow.uid);
  }

  async getMixStats(playlistUri: string): Promise<MixStats> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);

    const stats: MixStats = {
      rawMs: 0,
      mixedMs: 0,
      introsSkippedMs: 0,
      outrosSkippedMs: 0,
      overlapMs: 0,
      transitions: Math.max(0, p.tracks.length - 1),
      customTransitions: 0,
    };

    let entry = 0;
    for (let i = 0; i < p.tracks.length; i++) {
      const track = p.tracks[i];
      const next = p.tracks[i + 1];
      let overlap = null;
      if (next) {
        const custom = p.customTransitions.get(track.uid);
        if (custom && custom.toTrackUid === next.uid) {
          overlap = custom.overlap;
          stats.customTransitions++;
        } else {
          const auto = this.computeCandidatesForPair(track.uri, next.uri)[0];
          overlap = auto?.overlap ?? null;
        }
      }

      const exit = overlap?.startAMs ?? track.durationMs;
      const fade = overlap?.durationMs ?? 0;

      stats.rawMs += track.durationMs;
      stats.mixedMs += Math.max(0, exit - entry);
      stats.introsSkippedMs += entry;
      stats.outrosSkippedMs += Math.max(0, track.durationMs - exit - fade);
      stats.overlapMs += fade;
      entry = overlap?.startBMs ?? 0;
    }

    return stats;
  }

  async playPlaylist(playlistUri: string, startTrackUid?: string): Promise<NowPlayingState> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    let idx = 0;
    if (startTrackUid) {
      const found = p.tracks.findIndex((t) => t.uid === startTrackUid);
      if (found >= 0) idx = found;
    }
    this.playback = {
      isPlaying: true,
      contextUri: playlistUri,
      currentIndex: idx,
      positionMs: 0,
      startedAtMs: Date.now(),
    };
    return this.getNowPlaying();
  }

  async previewTransition(
    playlistUri: string,
    fromRow: { uri: string; uid: string },
    _toRow: { uri: string; uid: string },
  ): Promise<NowPlayingState> {
    const p = this.playlists.get(playlistUri);
    if (!p) throw new Error(`Mock playlist not found: ${playlistUri}`);
    const idx = Math.max(0, p.tracks.findIndex((t) => t.uid === fromRow.uid));
    const track = p.tracks[idx];
    const custom = p.customTransitions.get(fromRow.uid);
    const startAMs = custom?.overlap.startAMs ?? Math.max(0, (track?.durationMs ?? 200_000) - 20_000);
    this.playback = {
      isPlaying: true,
      contextUri: playlistUri,
      currentIndex: idx,
      positionMs: Math.max(0, startAMs - 3_000),
      startedAtMs: Date.now(),
    };
    return this.getNowPlaying();
  }

  async playbackControl(
    action: 'play' | 'pause' | 'next' | 'previous' | 'seek',
    positionMs?: number,
  ): Promise<NowPlayingState> {
    const state = await this.getNowPlaying();
    const p = this.playback.contextUri ? this.playlists.get(this.playback.contextUri) : null;

    switch (action) {
      case 'play':
        this.playback.isPlaying = true;
        this.playback.positionMs = state.positionMs;
        this.playback.startedAtMs = Date.now();
        break;
      case 'pause':
        this.playback.isPlaying = false;
        this.playback.positionMs = state.positionMs;
        break;
      case 'next':
        if (p && p.tracks.length > 0) {
          this.playback.currentIndex = Math.min(p.tracks.length - 1, this.playback.currentIndex + 1);
          this.playback.positionMs = 0;
          this.playback.startedAtMs = Date.now();
        }
        break;
      case 'previous':
        if (p && p.tracks.length > 0) {
          this.playback.currentIndex = Math.max(0, this.playback.currentIndex - 1);
          this.playback.positionMs = 0;
          this.playback.startedAtMs = Date.now();
        }
        break;
      case 'seek':
        if (typeof positionMs === 'number') {
          this.playback.positionMs = Math.max(0, positionMs);
          this.playback.startedAtMs = Date.now();
        }
        break;
    }
    return this.getNowPlaying();
  }

  async getNowPlaying(): Promise<NowPlayingState> {
    const p = this.playback.contextUri ? this.playlists.get(this.playback.contextUri) : null;
    const track = p?.tracks[this.playback.currentIndex] ?? null;
    const next = p?.tracks[this.playback.currentIndex + 1] ?? null;

    if (!track) {
      return {
        isPlaying: false,
        contextUri: this.playback.contextUri,
        trackUri: null,
        trackUid: null,
        trackName: null,
        artists: [],
        positionMs: 0,
        durationMs: 0,
        remainingMs: 0,
        currentIndex: null,
        nextTrack: null,
      };
    }

    const elapsed = this.playback.isPlaying ? Date.now() - this.playback.startedAtMs : 0;
    const positionMs = Math.min(track.durationMs, this.playback.positionMs + elapsed);

    return {
      isPlaying: this.playback.isPlaying,
      contextUri: this.playback.contextUri,
      trackUri: track.uri,
      trackUid: track.uid,
      trackName: track.name,
      artists: track.artists,
      positionMs,
      durationMs: track.durationMs,
      remainingMs: Math.max(0, track.durationMs - positionMs),
      currentIndex: this.playback.currentIndex,
      nextTrack: next
        ? {
            uri: next.uri,
            uid: next.uid,
            name: next.name,
            artists: next.artists,
          }
        : null,
    };
  }

  async triggerDjEffect(effect: DjEffectName, _bars?: number): Promise<PartyFxStatus> {
    if (effect === 'reset_clean') {
      this.fxState = {
        ...this.fxState,
        autopilotEnabled: false,
        intensity: 'off',
        clubBoostEnabled: false,
        activeEffect: null,
        eqBandsDb: { '60Hz': 0, '150Hz': 0, '400Hz': 0, '1kHz': 0, '2.4kHz': 0, '15kHz': 0 },
      };
      return { ...this.fxState };
    }
    const now = await this.getNowPlaying();
    this.fxState.effectsTriggeredCount++;
    this.fxState.activeEffect = effect === 'club_boost' ? null : effect;
    if (effect === 'club_boost') {
      this.fxState.clubBoostEnabled = true;
      this.fxState.eqBandsDb = { '60Hz': 5, '150Hz': 3.5, '400Hz': -1.5, '1kHz': 0.5, '2.4kHz': 2.5, '15kHz': 4 };
    }
    this.fxState.lastEffect = {
      name: effect,
      trackName: now.trackName,
      atIso: new Date().toISOString(),
    };
    return { ...this.fxState };
  }

  async setPartyFxAutopilot(
    intensity: FxAutopilotIntensity,
    options?: { playlistUri?: string; clubBoost?: boolean },
  ): Promise<PartyFxStatus> {
    if (intensity === 'off') {
      this.fxState.autopilotEnabled = false;
      this.fxState.intensity = 'off';
      this.fxState.clubBoostEnabled = false;
      this.fxState.eqBandsDb = { '60Hz': 0, '150Hz': 0, '400Hz': 0, '1kHz': 0, '2.4kHz': 0, '15kHz': 0 };
    } else {
      this.fxState.autopilotEnabled = true;
      this.fxState.intensity = intensity;
      this.fxState.clubBoostEnabled = options?.clubBoost !== false;
      this.fxState.eqBandsDb = { '60Hz': 5, '150Hz': 3.5, '400Hz': -1.5, '1kHz': 0.5, '2.4kHz': 2.5, '15kHz': 4 };
    }
    return { ...this.fxState };
  }

  async getPartyFxStatus(): Promise<PartyFxStatus> {
    return { ...this.fxState };
  }
}
