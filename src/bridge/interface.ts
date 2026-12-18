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

export interface SpotifyBridge {
  health(): Promise<HealthStatus>;
  listPlaylists(query?: string): Promise<PlaylistSummary[]>;
  getPlaylistTracks(playlistUri: string): Promise<PlaylistDetails>;
  getTrackStructures(trackUris: string[]): Promise<Map<string, TrackStructure>>;
  clonePlaylist(sourceUri: string, newName: string, orderedTrackUris?: string[]): Promise<string>;
  reorderPlaylist(playlistUri: string, orderedTrackUids: string[]): Promise<TrackWithMixData[]>;
  addTracksToPlaylist(
    playlistUri: string,
    trackUris: string[],
    insertAfterUid?: string,
  ): Promise<TrackWithMixData[]>;
  searchTracks(query: string, limit?: number): Promise<SearchTrackResult[]>;
  setMixMode(playlistUri: string, enabled: boolean): Promise<boolean>;
  getTransitionCandidates(
    pairs: Array<{ aUri: string; bUri: string; speedA?: number; speedB?: number }>,
  ): Promise<Map<string, TransitionCandidate[]>>;
  saveCustomTransition(
    playlistUri: string,
    fromRow: { uri: string; uid: string; speed?: number },
    toRow: { uri: string; uid: string; speed?: number },
    candidate: TransitionCandidate,
    options?: { presetRank?: number; overridePresetId?: number },
  ): Promise<SavedTransition>;
  resetTransition(playlistUri: string, fromRow: { uri: string; uid: string }): Promise<void>;
  getMixStats(playlistUri: string): Promise<MixStats>;
  playPlaylist(playlistUri: string, startTrackUid?: string): Promise<NowPlayingState>;
  previewTransition(
    playlistUri: string,
    fromRow: { uri: string; uid: string },
    toRow: { uri: string; uid: string },
  ): Promise<NowPlayingState>;
  playbackControl(
    action: 'play' | 'pause' | 'next' | 'previous' | 'seek',
    positionMs?: number,
  ): Promise<NowPlayingState>;
  getNowPlaying(): Promise<NowPlayingState>;

  // Live Mid-Song DJ FX Engine
  triggerDjEffect(effect: DjEffectName, bars?: number): Promise<PartyFxStatus>;
  setPartyFxAutopilot(
    intensity: FxAutopilotIntensity,
    options?: { playlistUri?: string; clubBoost?: boolean },
  ): Promise<PartyFxStatus>;
  getPartyFxStatus(): Promise<PartyFxStatus>;
}
