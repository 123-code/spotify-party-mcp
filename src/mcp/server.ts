import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SpotifyBridge } from '../bridge/interface.js';
import {
  pairKey,
  pickTransitionCandidate,
  planPartySet,
  resolveBarPreference,
  selectCandidatePairsToFetch,
} from '../dj/planner.js';
import type { EnergyArc, TransitionCandidate, TransitionStyle } from '../types.js';

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function jsonText(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(message: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

const EnergyArcSchema = z
  .enum(['build', 'peak', 'wave', 'chill', 'keep_order'])
  .describe(
    'How to sequence track energy & BPM: "build" (warm-up to peak), "peak" (high energy immediately), "wave" (2-peak club arc), "chill" (smooth low-drift vibe), or "keep_order" (keep existing track order and only tune transitions).',
  );

const TransitionStyleSchema = z
  .enum(['auto', 'smooth_blend', 'balanced', 'tight_drop', 'custom_bars'])
  .describe(
    'Transition pacing style: "smooth_blend" (16-bar long blends), "balanced" (8-bar club blends), "tight_drop" (4-bar fast energetic drops), "auto" (Spotify top-ranked), or "custom_bars".',
  );

export function createSpotifyPartyMcpServer(bridge: SpotifyBridge): McpServer {
  const server = new McpServer(
    {
      name: 'spotify-party-mcp',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
      },
    },
  );

  // Built-in prompt so any AI chat knows how to act as a DJ immediately
  server.registerPrompt(
    'party_dj',
    {
      title: 'AI Spotify Party DJ',
      description: 'Guide the AI to find a playlist, enable Spotify Mix mode, sequence an energy arc, program transitions, and steer the party live.',
      argsSchema: {
        playlist: z.string().describe('Playlist name or vibe requested by the user'),
        vibe: z.string().optional().describe('Party energy / transition style instructions'),
      },
    },
    async ({ playlist, vibe }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Act as my live AI DJ controlling Spotify's native Mix transitions.\n` +
              `1. Check status with check_spotify_status if needed.\n` +
              `2. Use start_party for playlist "${playlist}"` +
              (vibe ? ` matching this vibe: "${vibe}".` : ' with an energetic build arc and smooth beatmatched transitions.') +
              `\n3. Report the party setlist order, BPM & Camelot flow, programmed transitions, and mixed playtime clearly.\n` +
              `4. Stay ready to steer upcoming tracks or insert song requests mid-party via steer_live_party and insert_track_next.`,
          },
        },
      ],
    }),
  );

  // 1. Health / Connection check
  server.registerTool(
    'check_spotify_status',
    {
      title: 'Check Spotify Mix Engine Status',
      description:
        'Verify whether the server is connected to Spotify Desktop (with Spicetify + PlaylistMixingAPI ready) or running in mock dry-run mode.',
    },
    async () => {
      const status = await bridge.health();
      return jsonText(status);
    },
  );

  // 2. Find / list playlists
  server.registerTool(
    'find_playlists',
    {
      title: 'Find Spotify Playlists',
      description: 'List or search playlists in the user\'s Spotify library by name.',
      inputSchema: {
        query: z.string().optional().describe('Optional case-insensitive substring to filter playlist names'),
      },
    },
    async ({ query }) => {
      try {
        const playlists = await bridge.listPlaylists(query);
        return jsonText({ count: playlists.length, playlists });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 3. Inspect playlist BPM / Key / Mix data
  server.registerTool(
    'inspect_playlist_mix',
    {
      title: 'Inspect Playlist Mix & Audio Data',
      description:
        'Read all tracks in a Spotify playlist along with Spotify\'s internal BPM, Camelot musical key, Mix mode status, and mixed vs. full playtime stats.',
      inputSchema: {
        playlist_uri: z.string().describe('Spotify playlist URI, e.g. spotify:playlist:...'),
      },
    },
    async ({ playlist_uri }) => {
      try {
        const details = await bridge.getPlaylistTracks(playlist_uri);
        const stats = await bridge.getMixStats(playlist_uri);
        return jsonText({
          ...details,
          trackCount: details.tracks.length,
          mixStats: {
            ...stats,
            rawDuration: formatDuration(stats.rawMs),
            mixedDuration: formatDuration(stats.mixedMs),
            timeSavedByMixing: formatDuration(stats.rawMs - stats.mixedMs),
          },
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 4. Start the party! (Hero one-shot orchestration tool)
  server.registerTool(
    'start_party',
    {
      title: 'Start Party Mix on a Playlist',
      description:
        'Find a Spotify playlist, analyze every track\'s BPM & Camelot key, sequence a DJ energy arc, turn ON Spotify\'s native Mix (Remix) mode, program beatmatched song transitions onto every pair, and start playback.',
      inputSchema: {
        playlist_query: z
          .string()
          .optional()
          .describe('Playlist name or search phrase (e.g. "Friday House"). Provide either playlist_query or playlist_uri.'),
        playlist_uri: z
          .string()
          .optional()
          .describe('Exact Spotify playlist URI (spotify:playlist:...). Takes precedence over playlist_query.'),
        energy_arc: EnergyArcSchema.default('build'),
        transition_style: TransitionStyleSchema.default('balanced'),
        preferred_bars: z
          .union([z.literal(16), z.literal(8), z.literal(4)])
          .optional()
          .describe('Explicit bar length when transition_style is "custom_bars" (16 = long blend, 8 = balanced, 4 = fast drop).'),
        clone_playlist: z
          .boolean()
          .default(true)
          .describe('If true (recommended), creates a non-destructive "Party Mix — <Name>" playlist so your original order stays safe.'),
        party_playlist_name: z
          .string()
          .optional()
          .describe('Optional custom name for the cloned party playlist.'),
        autoplay: z
          .boolean()
          .default(true)
          .describe('Start playing the mixed playlist immediately once transitions are programmed.'),
      },
    },
    async (args) => {
      try {
        // Resolve source playlist URI
        let sourceUri = args.playlist_uri;
        let sourceName = '';

        if (!sourceUri) {
          if (!args.playlist_query) {
            return errorResult('Provide either playlist_query or playlist_uri.');
          }
          const matches = await bridge.listPlaylists(args.playlist_query);
          if (matches.length === 0) {
            const all = await bridge.listPlaylists();
            return errorResult(
              `No playlist matched "${args.playlist_query}". Available playlists: ${all.map((p) => p.name).join(', ')}`,
            );
          }
          // Prefer exact case-insensitive match if available
          const exact = matches.find((p) => p.name.toLowerCase() === args.playlist_query!.trim().toLowerCase());
          const chosen = exact ?? matches[0];
          sourceUri = chosen.uri;
          sourceName = chosen.name;
        }

        const sourceDetails = await bridge.getPlaylistTracks(sourceUri);
        sourceName = sourceDetails.name || sourceName;
        if (sourceDetails.tracks.length < 2) {
          return errorResult(`Playlist "${sourceName}" needs at least 2 tracks to mix transitions.`);
        }

        // Fetch transition candidates for promising harmonic/BPM pairs
        const candidatePairs =
          args.energy_arc === 'keep_order'
            ? sourceDetails.tracks.slice(0, -1).map((a, i) => ({
                aUri: a.uri,
                bUri: sourceDetails.tracks[i + 1].uri,
                speedA: a.speed,
                speedB: sourceDetails.tracks[i + 1].speed,
              }))
            : selectCandidatePairsToFetch(sourceDetails.tracks);

        const candidatesMap = await bridge.getTransitionCandidates(candidatePairs);

        // Plan track order & best transitions
        const plan = planPartySet(sourceDetails.tracks, candidatesMap, {
          energyArc: args.energy_arc as EnergyArc,
          transitionStyle: args.transition_style as TransitionStyle,
          preferredBars: args.preferred_bars,
        });

        // Ensure every consecutive planned pair has candidates fetched
        const missingPairs = plan.pairs
          .filter((p) => !candidatesMap.has(pairKey(p.from.uri, p.to.uri)))
          .map((p) => ({
            aUri: p.from.uri,
            bUri: p.to.uri,
            speedA: p.from.speed,
            speedB: p.to.speed,
          }));
        if (missingPairs.length > 0) {
          const extra = await bridge.getTransitionCandidates(missingPairs);
          for (const [k, v] of extra) candidatesMap.set(k, v);
        }

        // Clone or reorder in place
        let activeUri = sourceUri;
        let activeName = sourceName;
        let activeTracks = sourceDetails.tracks;

        if (args.clone_playlist) {
          activeName = args.party_playlist_name || `Party Mix — ${sourceName}`;
          activeUri = await bridge.clonePlaylist(
            sourceUri,
            activeName,
            plan.orderedTracks.map((t) => t.uri),
          );
          activeTracks = (await bridge.getPlaylistTracks(activeUri)).tracks;
        } else if (args.energy_arc !== 'keep_order') {
          activeTracks = await bridge.reorderPlaylist(
            activeUri,
            plan.orderedTracks.map((t) => t.uid),
          );
        }

        // Enable Spotify's native Mix mode
        const mixEnabled = await bridge.setMixMode(activeUri, true);
        if (!mixEnabled) {
          return errorResult(
            `Could not enable Spotify Mix mode on "${activeName}". Make sure you have Spotify Premium and own/can edit this playlist.`,
          );
        }

        // Program transitions onto each track row (using the active playlist's row UIDs!)
        const barPref = resolveBarPreference(args.transition_style as TransitionStyle, args.preferred_bars);
        const programmedTransitions: Array<{
          index: number;
          from: string;
          to: string;
          fromBpm: number | null;
          toBpm: number | null;
          fromKey: string | null;
          toKey: string | null;
          bars: number | null;
          overlapSec: number | null;
          beatmatched: boolean;
          preset: string | null;
        }> = [];

        for (let i = 0; i < activeTracks.length - 1; i++) {
          const rowA = activeTracks[i];
          const rowB = activeTracks[i + 1];
          const candidates = candidatesMap.get(pairKey(rowA.uri, rowB.uri)) ?? [];
          const picked = pickTransitionCandidate(candidates, barPref);

          let savedPresetLabel: string | null = null;
          if (picked && args.transition_style !== 'auto') {
            const saved = await bridge.saveCustomTransition(activeUri, rowA, rowB, picked, 0);
            savedPresetLabel =
              saved.preset?.label ?? (saved.preset?.id !== undefined ? `Preset #${saved.preset.id}` : 'Spotify Auto');
          } else if (picked) {
            savedPresetLabel = picked.rankedPresets?.[0]?.preset?.label ?? 'Spotify Auto';
          }

          programmedTransitions.push({
            index: i + 1,
            from: `${rowA.name} — ${rowA.artists.join(', ')}`,
            to: `${rowB.name} — ${rowB.artists.join(', ')}`,
            fromBpm: rowA.bpm,
            toBpm: rowB.bpm,
            fromKey: rowA.camelotKey,
            toKey: rowB.camelotKey,
            bars: picked?.overlap.durationBars ?? null,
            overlapSec: picked?.overlap.durationMs ? Number((picked.overlap.durationMs / 1000).toFixed(1)) : null,
            beatmatched: Boolean(picked?.overlap.isBeatmatched),
            preset: savedPresetLabel,
          });
        }

        const stats = await bridge.getMixStats(activeUri);
        const nowPlaying = args.autoplay ? await bridge.playPlaylist(activeUri) : await bridge.getNowPlaying();

        return jsonText({
          status: args.autoplay ? 'party_started' : 'party_ready',
          sourcePlaylist: { uri: sourceUri, name: sourceName },
          activePlaylist: {
            uri: activeUri,
            name: activeName,
            cloned: args.clone_playlist,
            mixEnabled,
          },
          settings: {
            energyArc: args.energy_arc,
            transitionStyle: args.transition_style,
            barPreference: barPref,
          },
          summary: {
            totalTracks: activeTracks.length,
            beatmatchedTransitions: programmedTransitions.filter((t) => t.beatmatched).length,
            totalTransitions: programmedTransitions.length,
            bpmRange: plan.summary.bpmRange,
            rawDuration: formatDuration(stats.rawMs),
            mixedDuration: formatDuration(stats.mixedMs),
            customTransitionsSaved: stats.customTransitions,
          },
          nowPlaying,
          setlist: activeTracks.map((t, idx) => ({
            position: idx + 1,
            uid: t.uid,
            uri: t.uri,
            name: t.name,
            artists: t.artists,
            bpm: t.bpm,
            camelotKey: t.camelotKey,
          })),
          transitions: programmedTransitions,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 5. Inspect Spotify's computed transition candidates for a specific track pair
  server.registerTool(
    'get_transition_candidates',
    {
      title: 'Get Spotify Transition Candidates',
      description:
        'Fetch Spotify\'s ranked beat-grid transition candidates (bar lengths, cue-out/cue-in ms, beatmatch flag, score, and ranked Fade/Rise/Blend presets) for a specific track pair.',
      inputSchema: {
        from_track_uri: z.string().describe('Outgoing Spotify track URI (spotify:track:...)'),
        to_track_uri: z.string().describe('Incoming Spotify track URI (spotify:track:...)'),
      },
    },
    async ({ from_track_uri, to_track_uri }) => {
      try {
        const map = await bridge.getTransitionCandidates([{ aUri: from_track_uri, bUri: to_track_uri }]);
        const candidates = map.get(pairKey(from_track_uri, to_track_uri)) ?? [];
        return jsonText({
          fromTrackUri: from_track_uri,
          toTrackUri: to_track_uri,
          candidateCount: candidates.length,
          candidates: candidates.map((c, index) => ({
            candidateIndex: index,
            score: c.computedScore,
            durationBars: c.overlap.durationBars ?? null,
            durationSec: c.overlap.durationMs ? Number((c.overlap.durationMs / 1000).toFixed(1)) : null,
            isBeatmatched: Boolean(c.overlap.isBeatmatched),
            overlap: c.overlap,
            rankedPresets: c.rankedPresets ?? [],
          })),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 6. Set or edit an individual transition between Track A and Track B
  server.registerTool(
    'set_track_transition',
    {
      title: 'Set Custom Track Transition',
      description:
        'Customize the Spotify Mix transition leaving a specific track row in a mixed playlist (pick bar length, candidate index, EQ/filter preset rank, manual cue-out/cue-in ms, or reset back to Spotify Auto).',
      inputSchema: {
        playlist_uri: z.string().describe('Active mixed Spotify playlist URI'),
        from_track_uid: z
          .string()
          .optional()
          .describe('Row UID of the outgoing track (from inspect_playlist_mix / start_party). Alternatively pass track_position (1-based).'),
        track_position: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based index of the outgoing track in the playlist (alternative to from_track_uid).'),
        preferred_bars: z
          .union([z.literal(16), z.literal(8), z.literal(4)])
          .optional()
          .describe('Pick Spotify\'s best beatmatched transition of this bar length.'),
        candidate_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Pick an explicit candidate index from get_transition_candidates.'),
        preset_rank: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Which ranked EQ/filter preset to apply (0 = top recommended, 1 = alternate e.g. Rise/Blend, 2 = Fade).'),
        start_a_ms: z.number().int().min(0).optional().describe('Optional manual cue-out timestamp (ms) on outgoing track A.'),
        start_b_ms: z.number().int().min(0).optional().describe('Optional manual cue-in timestamp (ms) on incoming track B.'),
        duration_ms: z.number().int().min(500).optional().describe('Optional manual overlap length in milliseconds.'),
        reset_to_auto: z.boolean().default(false).describe('If true, clears the custom transition so Spotify handles this pair automatically.'),
      },
    },
    async (args) => {
      try {
        const details = await bridge.getPlaylistTracks(args.playlist_uri);
        const idx = args.from_track_uid
          ? details.tracks.findIndex((t) => t.uid === args.from_track_uid)
          : args.track_position
            ? args.track_position - 1
            : -1;

        if (idx < 0 || idx >= details.tracks.length - 1) {
          return errorResult(
            `Outgoing track not found or is the final track in "${details.name}". Provide a valid from_track_uid or track_position between 1 and ${Math.max(1, details.tracks.length - 1)}.`,
          );
        }

        const rowA = details.tracks[idx];
        const rowB = details.tracks[idx + 1];

        if (args.reset_to_auto) {
          await bridge.resetTransition(args.playlist_uri, rowA);
          return jsonText({
            status: 'reset_to_auto',
            from: rowA.name,
            to: rowB.name,
          });
        }

        if (!details.mixEnabled) {
          await bridge.setMixMode(args.playlist_uri, true);
        }

        const map = await bridge.getTransitionCandidates([
          { aUri: rowA.uri, bUri: rowB.uri, speedA: rowA.speed, speedB: rowB.speed },
        ]);
        const candidates = map.get(pairKey(rowA.uri, rowB.uri)) ?? [];

        let chosen: TransitionCandidate | null = null;
        if (typeof args.candidate_index === 'number' && candidates[args.candidate_index]) {
          chosen = candidates[args.candidate_index];
        } else if (args.preferred_bars) {
          chosen = pickTransitionCandidate(candidates, args.preferred_bars);
        } else {
          chosen = candidates[0] ?? null;
        }

        if (!chosen) {
          chosen = {
            overlap: {
              startAMs: Math.max(0, rowA.durationMs - 15_000),
              startBMs: 0,
              durationMs: 8_000,
              isBeatmatched: false,
            },
            computedScore: 2.0,
          };
        }

        // Apply any manual timing overrides requested by the AI
        const customized: TransitionCandidate = {
          ...chosen,
          overlap: {
            ...chosen.overlap,
            ...(args.start_a_ms !== undefined ? { startAMs: args.start_a_ms } : {}),
            ...(args.start_b_ms !== undefined ? { startBMs: args.start_b_ms } : {}),
            ...(args.duration_ms !== undefined ? { durationMs: args.duration_ms } : {}),
          },
        };

        const saved = await bridge.saveCustomTransition(
          args.playlist_uri,
          rowA,
          rowB,
          customized,
          args.preset_rank,
        );

        return jsonText({
          status: 'transition_updated',
          playlistUri: args.playlist_uri,
          from: { position: idx + 1, name: rowA.name, uid: rowA.uid, bpm: rowA.bpm, camelotKey: rowA.camelotKey },
          to: { position: idx + 2, name: rowB.name, uid: rowB.uid, bpm: rowB.bpm, camelotKey: rowB.camelotKey },
          savedTransition: saved,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 7. Live mid-party steering (locks current track & re-sequences/re-mixes everything upcoming!)
  server.registerTool(
    'steer_live_party',
    {
      title: 'Steer Live Party Upcoming Tracks & Transitions',
      description:
        'Dynamically adjust an already-playing mixed playlist ahead of the playhead! Keeps played tracks and the currently playing track untouched, then reorders upcoming tracks and re-programs their Spotify Mix transitions to match a new energy arc or transition pacing.',
      inputSchema: {
        playlist_uri: z
          .string()
          .optional()
          .describe('Playlist URI to steer. Defaults to the currently playing playlist context.'),
        energy_arc: EnergyArcSchema.default('peak'),
        transition_style: TransitionStyleSchema.default('tight_drop'),
        preferred_bars: z.union([z.literal(16), z.literal(8), z.literal(4)]).optional(),
        also_update_current_outro: z
          .boolean()
          .default(true)
          .describe('Also update the transition leaving the currently playing song into the new next track.'),
      },
    },
    async (args) => {
      try {
        const now = await bridge.getNowPlaying();
        const playlistUri = args.playlist_uri ?? now.contextUri;
        if (!playlistUri || !playlistUri.startsWith('spotify:playlist:')) {
          return errorResult('No active Spotify playlist detected. Pass playlist_uri or start a party first.');
        }

        const details = await bridge.getPlaylistTracks(playlistUri);
        const currentIdx = now.trackUid
          ? details.tracks.findIndex((t) => t.uid === now.trackUid)
          : (now.currentIndex ?? -1);

        const lockPrefixCount = currentIdx >= 0 ? currentIdx + 1 : 0;
        const upcomingCount = details.tracks.length - lockPrefixCount;
        if (upcomingCount < 1) {
          return errorResult('There are no upcoming tracks left after the current song to steer.');
        }

        const relevantTracks =
          lockPrefixCount > 0 ? details.tracks.slice(lockPrefixCount - 1) : details.tracks;
        const candidatePairs = selectCandidatePairsToFetch(relevantTracks);
        const candidatesMap = await bridge.getTransitionCandidates(candidatePairs);

        const plan = planPartySet(details.tracks, candidatesMap, {
          energyArc: args.energy_arc as EnergyArc,
          transitionStyle: args.transition_style as TransitionStyle,
          preferredBars: args.preferred_bars,
          lockPrefixCount,
        });

        let updatedTracks = details.tracks;
        if (args.energy_arc !== 'keep_order') {
          updatedTracks = await bridge.reorderPlaylist(
            playlistUri,
            plan.orderedTracks.map((t) => t.uid),
          );
        }

        if (!details.mixEnabled) {
          await bridge.setMixMode(playlistUri, true);
        }

        const barPref = resolveBarPreference(args.transition_style as TransitionStyle, args.preferred_bars);
        const startPairIdx = args.also_update_current_outro ? Math.max(0, lockPrefixCount - 1) : lockPrefixCount;

        // Fetch any missing consecutive pairs after reorder
        const missing = [];
        for (let i = startPairIdx; i < updatedTracks.length - 1; i++) {
          const a = updatedTracks[i];
          const b = updatedTracks[i + 1];
          if (!candidatesMap.has(pairKey(a.uri, b.uri))) {
            missing.push({ aUri: a.uri, bUri: b.uri, speedA: a.speed, speedB: b.speed });
          }
        }
        if (missing.length > 0) {
          const extra = await bridge.getTransitionCandidates(missing);
          for (const [k, v] of extra) candidatesMap.set(k, v);
        }

        const updatedTransitions = [];
        for (let i = startPairIdx; i < updatedTracks.length - 1; i++) {
          const rowA = updatedTracks[i];
          const rowB = updatedTracks[i + 1];
          const candidates = candidatesMap.get(pairKey(rowA.uri, rowB.uri)) ?? [];
          const picked = pickTransitionCandidate(candidates, barPref);
          if (picked && args.transition_style !== 'auto') {
            await bridge.saveCustomTransition(playlistUri, rowA, rowB, picked, 0);
          }
          updatedTransitions.push({
            position: i + 1,
            from: rowA.name,
            to: rowB.name,
            bars: picked?.overlap.durationBars ?? null,
            beatmatched: Boolean(picked?.overlap.isBeatmatched),
          });
        }

        return jsonText({
          status: 'party_steered',
          playlistUri,
          lockedThroughTrack: currentIdx >= 0 ? updatedTracks[currentIdx]?.name ?? null : null,
          newSettings: { energyArc: args.energy_arc, transitionStyle: args.transition_style, barPreference: barPref },
          upcomingQueue: updatedTracks.slice(lockPrefixCount).map((t, idx) => ({
            upNext: idx + 1,
            name: t.name,
            artists: t.artists,
            bpm: t.bpm,
            camelotKey: t.camelotKey,
            uid: t.uid,
          })),
          updatedTransitions,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 8. Insert a requested song next & auto-program transitions in and out of it
  server.registerTool(
    'insert_track_next',
    {
      title: 'Insert Song Request Next & Mix Transitions',
      description:
        'Search Spotify for a song (or pass a track URI), insert it directly after the currently playing song in the active party playlist, and program beatmatched Spotify Mix transitions both into and out of it.',
      inputSchema: {
        track_query: z.string().optional().describe('Song title and/or artist to search on Spotify (e.g. "One More Time Daft Punk").'),
        track_uri: z.string().optional().describe('Explicit Spotify track URI (spotify:track:...).'),
        playlist_uri: z.string().optional().describe('Target party playlist URI (defaults to currently playing playlist).'),
        transition_style: TransitionStyleSchema.default('balanced'),
        preferred_bars: z.union([z.literal(16), z.literal(8), z.literal(4)]).optional(),
      },
    },
    async (args) => {
      try {
        const now = await bridge.getNowPlaying();
        const playlistUri = args.playlist_uri ?? now.contextUri;
        if (!playlistUri || !playlistUri.startsWith('spotify:playlist:')) {
          return errorResult('No active Spotify playlist detected. Pass playlist_uri or start a party first.');
        }

        let trackUri = args.track_uri;
        let matchedTrackInfo = null;
        if (!trackUri) {
          if (!args.track_query) return errorResult('Provide either track_query or track_uri.');
          const results = await bridge.searchTracks(args.track_query, 5);
          if (results.length === 0) {
            return errorResult(`No Spotify tracks found for "${args.track_query}".`);
          }
          matchedTrackInfo = results[0];
          trackUri = results[0].uri;
        }

        const beforeDetails = await bridge.getPlaylistTracks(playlistUri);
        const anchorUid = now.trackUid ?? beforeDetails.tracks[0]?.uid;
        const afterTracks = await bridge.addTracksToPlaylist(playlistUri, [trackUri], anchorUid);

        const insertedIdx = anchorUid
          ? afterTracks.findIndex((t, idx) => idx > 0 && afterTracks[idx - 1].uid === anchorUid && t.uri === trackUri)
          : afterTracks.length - 1;
        const idx = insertedIdx >= 0 ? insertedIdx : afterTracks.findIndex((t) => t.uri === trackUri);

        const pairsToMix: Array<{ aIdx: number; bIdx: number }> = [];
        if (idx > 0) pairsToMix.push({ aIdx: idx - 1, bIdx: idx });
        if (idx >= 0 && idx < afterTracks.length - 1) pairsToMix.push({ aIdx: idx, bIdx: idx + 1 });

        const barPref = resolveBarPreference(args.transition_style as TransitionStyle, args.preferred_bars);
        const candidatesMap = await bridge.getTransitionCandidates(
          pairsToMix.map(({ aIdx, bIdx }) => ({
            aUri: afterTracks[aIdx].uri,
            bUri: afterTracks[bIdx].uri,
            speedA: afterTracks[aIdx].speed,
            speedB: afterTracks[bIdx].speed,
          })),
        );

        const programmed = [];
        for (const { aIdx, bIdx } of pairsToMix) {
          const rowA = afterTracks[aIdx];
          const rowB = afterTracks[bIdx];
          const candidates = candidatesMap.get(pairKey(rowA.uri, rowB.uri)) ?? [];
          const picked = pickTransitionCandidate(candidates, barPref);
          if (picked) {
            await bridge.saveCustomTransition(playlistUri, rowA, rowB, picked, 0);
          }
          programmed.push({
            from: rowA.name,
            to: rowB.name,
            bars: picked?.overlap.durationBars ?? null,
            beatmatched: Boolean(picked?.overlap.isBeatmatched),
          });
        }

        return jsonText({
          status: 'track_inserted_and_mixed',
          playlistUri,
          insertedTrack: idx >= 0 ? afterTracks[idx] : matchedTrackInfo,
          insertedAtPosition: idx + 1,
          programmedTransitions: programmed,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 9. Now playing
  server.registerTool(
    'get_now_playing',
    {
      title: 'Get Now Playing State',
      description: 'Read the currently playing track, playhead position, remaining time, active playlist URI, and up-next track.',
    },
    async () => {
      try {
        const state = await bridge.getNowPlaying();
        return jsonText({
          ...state,
          positionFormatted: formatDuration(state.positionMs),
          durationFormatted: formatDuration(state.durationMs),
          remainingFormatted: formatDuration(state.remainingMs),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 10. Playback transport control
  server.registerTool(
    'playback_control',
    {
      title: 'Control Spotify Playback',
      description: 'Play, pause, skip to next/previous track, or seek within the current track.',
      inputSchema: {
        action: z.enum(['play', 'pause', 'next', 'previous', 'seek']),
        position_ms: z.number().int().min(0).optional().describe('Target timestamp in ms when action is "seek".'),
      },
    },
    async ({ action, position_ms }) => {
      try {
        const state = await bridge.playbackControl(action, position_ms);
        return jsonText(state);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  return server;
}
