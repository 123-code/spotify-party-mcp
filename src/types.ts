export const CAMELOT_ORDER = [
  '1A', '1B', '2A', '2B', '3A', '3B', '4A', '4B', '5A', '5B', '6A', '6B',
  '7A', '7B', '8A', '8B', '9A', '9B', '10A', '10B', '11A', '11B', '12A', '12B',
] as const;

export type CamelotCode = (typeof CAMELOT_ORDER)[number];

export interface PlaylistSummary {
  uri: string;
  name: string;
  canAdd: boolean;
  folderPath?: string;
}

export interface TrackWithMixData {
  uri: string;
  uid: string;
  name: string;
  artists: string[];
  durationMs: number;
  bpm: number | null;
  camelotKey: CamelotCode | null;
  speed: number;
}

export interface SearchTrackResult {
  uri: string;
  name: string;
  artists: string[];
  durationMs: number;
  bpm: number | null;
  camelotKey: CamelotCode | null;
}

export interface BarEnergy {
  barIndex: number;
  startMs: number;
  endMs: number;
  low: number;
  mid: number;
  high: number;
  energy: number;
}

export interface TrackStructure {
  uri: string;
  exactBpm: number | null;
  camelotKey: CamelotCode | null;
  bars: BarEnergy[];
}

export interface Overlap {
  startAMs?: number;
  startBMs?: number;
  durationMs?: number;
  durationBars?: number;
  speedA?: number;
  speedB?: number;
  isBeatmatched?: boolean;
}

export interface TransitionPreset {
  id?: number;
  type?: number;
  label?: string;
}

export interface RankedPreset {
  preset?: TransitionPreset;
  computedScore?: number;
}

export interface TransitionCandidate {
  overlap: Overlap;
  computedScore: number;
  rankedPresets?: RankedPreset[];
}

export interface SavedTransition {
  fromTrackUri: string;
  fromTrackUid: string;
  toTrackUri: string;
  toTrackUid: string;
  overlap: Overlap;
  preset?: TransitionPreset;
  isCustom: boolean;
}

export interface MixStats {
  rawMs: number;
  mixedMs: number;
  introsSkippedMs: number;
  outrosSkippedMs: number;
  overlapMs: number;
  transitions: number;
  customTransitions: number;
}

export interface NowPlayingState {
  isPlaying: boolean;
  contextUri: string | null;
  trackUri: string | null;
  trackUid: string | null;
  trackName: string | null;
  artists: string[];
  positionMs: number;
  durationMs: number;
  remainingMs: number;
  currentIndex: number | null;
  nextTrack: {
    uri: string;
    uid: string;
    name: string;
    artists: string[];
  } | null;
}

export interface HealthStatus {
  mode: 'live' | 'mock';
  connected: boolean;
  cdpPort?: number;
  spicetifyReady: boolean;
  mixingApiReady: boolean;
  message: string;
}

export type EnergyArc = 'build' | 'peak' | 'wave' | 'chill' | 'keep_order';
export type TransitionStyle =
  | 'auto'
  | 'smooth_blend'
  | 'balanced'
  | 'tight_drop'
  | 'insane_club'
  | 'quick_mix'
  | 'custom_bars';
export type BarPreference = 16 | 8 | 4 | 2 | 'auto';

export type DjEffectName =
  | 'bass_drop'
  | 'beat_loop_roll'
  | 'airhorn'
  | 'vinyl_spinback'
  | 'dub_siren'
  | 'filter_sweep'
  | 'telephone_megaphone'
  | 'beat_gate'
  | 'pump_bounce'
  | 'club_boost'
  | 'reset_clean';

export type FxAutopilotIntensity = 'off' | 'club' | 'hype' | 'insane';

export interface ScheduledTrackCue {
  dropBar: number;
  buildStartMs: number;
  oneBarStartMs: number;
  dropMs: number;
  dropTimeFormatted: string;
  kind: 'bass_drop' | 'chorus_surge';
  assignedEffect: string;
  fired: boolean;
}

export interface PartyFxStatus {
  autopilotEnabled: boolean;
  intensity: FxAutopilotIntensity;
  clubBoostEnabled: boolean;
  activeEffect: string | null;
  currentBpm: number | null;
  trackRootKey?: string | null;
  upcomingCues?: ScheduledTrackCue[];
  effectsTriggeredCount: number;
  lastEffect: {
    name: string;
    trackName: string | null;
    atIso: string;
  } | null;
  eqBandsDb: Record<string, number>;
  baseVolume: number;
}

export interface PlaylistDetails {
  uri: string;
  name: string;
  mixEnabled: boolean;
  canEdit: boolean;
  tracks: TrackWithMixData[];
}
