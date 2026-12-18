import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MockSpotifyBridge } from '../bridge/mock-bridge.js';
import { describeHarmonicRelationship, harmonicCost } from '../dj/camelot.js';
import { planPartySet, selectCandidatePairsToFetch } from '../dj/planner.js';
import { buildQuickMixTransitions } from '../dj/quick-mix.js';
import { startStreamableHttpServer } from '../mcp/http-transport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  assert.ok(!result.isError, `Tool call returned error: ${JSON.stringify(result)}`);
  const content = result.content as Array<{ type: string; text?: string }>;
  const first = content.find((c) => c.type === 'text' && typeof c.text === 'string');
  assert.ok(first?.text, 'Expected text content in MCP tool result');
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function testCamelotAndPlanner(): Promise<void> {
  assert.equal(harmonicCost('8A', '8A'), 0);
  assert.equal(harmonicCost('8A', '9A'), 1);
  assert.equal(harmonicCost('8A', '8B'), 1.5);
  assert.equal(harmonicCost('8A', '10A'), 3);
  assert.match(describeHarmonicRelationship('8A', '9A'), /harmonic neighbor/);

  const bridge = new MockSpotifyBridge();
  const details = await bridge.getPlaylistTracks('spotify:playlist:mock_house_party');
  const pairs = selectCandidatePairsToFetch(details.tracks);
  const candidates = await bridge.getTransitionCandidates(pairs);

  const buildPlan = planPartySet(details.tracks, candidates, {
    energyArc: 'build',
    transitionStyle: 'smooth_blend',
  });
  assert.equal(buildPlan.orderedTracks.length, details.tracks.length);
  assert.ok(buildPlan.summary.beatmatchedPairs >= details.tracks.length - 2, 'Expected mostly beatmatched transitions');
  assert.ok(
    (buildPlan.orderedTracks[0].bpm ?? 0) <= (buildPlan.orderedTracks[buildPlan.orderedTracks.length - 1].bpm ?? 0),
    'Build arc should end at or above opening BPM',
  );

  // Verify live-steering prefix lock keeps first 3 tracks untouched
  const lockedPlan = planPartySet(buildPlan.orderedTracks, candidates, {
    energyArc: 'peak',
    transitionStyle: 'tight_drop',
    lockPrefixCount: 3,
  });
  assert.deepEqual(
    lockedPlan.orderedTracks.slice(0, 3).map((t) => t.uid),
    buildPlan.orderedTracks.slice(0, 3).map((t) => t.uid),
    'Locked prefix tracks must remain unchanged during live steering',
  );

  // Verify quick_mix cuts mid-song (~60s per track) instead of waiting for full 3-4 min outro
  const structures = await bridge.getTrackStructures(buildPlan.orderedTracks.map((t) => t.uri));
  const qm = buildQuickMixTransitions(buildPlan.orderedTracks, structures, { targetTrackPlaySec: 60 });
  assert.equal(qm.length, buildPlan.orderedTracks.length - 1);
  for (const entry of qm) {
    assert.ok(entry.audiblePlaySec >= 35 && entry.audiblePlaySec <= 95, `Unexpected quick-mix play length: ${entry.audiblePlaySec}s`);
    assert.ok(entry.fromExitMs < entry.from.durationMs - 25_000, 'Quick-mix must exit mid-song, well before track outro');
  }

  console.log('✓ Unit tests passed: Camelot wheel + DJ energy-arc planner + mid-song quick_mix planner');
}

async function testStdioMcpEndToEnd(): Promise<void> {
  const client = new Client({ name: 'test-stdio-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: [path.join(PROJECT_ROOT, 'dist/index.js'), '--mock'],
    stderr: 'pipe',
  });

  await client.connect(transport);
  try {
    const toolsResp = await client.listTools();
    const toolNames = toolsResp.tools.map((t) => t.name);
    for (const expected of [
      'check_spotify_status',
      'find_playlists',
      'inspect_playlist_mix',
      'start_party',
      'get_transition_candidates',
      'set_track_transition',
      'preview_transition',
      'steer_live_party',
      'insert_track_next',
      'trigger_dj_effect',
      'set_party_fx_autopilot',
      'get_party_fx_status',
      'get_now_playing',
      'playback_control',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool: ${expected}`);
    }

    const promptsResp = await client.listPrompts();
    assert.ok(promptsResp.prompts.some((p) => p.name === 'party_dj'), 'Missing party_dj prompt');

    // 1. Check status
    const status = parseToolJson(await client.callTool({ name: 'check_spotify_status', arguments: {} }));
    assert.equal(status.mode, 'mock');
    assert.equal(status.mixingApiReady, true);

    // 2. Find playlist
    const found = parseToolJson(await client.callTool({ name: 'find_playlists', arguments: { query: 'house' } }));
    assert.equal(found.count, 1);

    // 3. Start the party!
    const started = parseToolJson(
      await client.callTool({
        name: 'start_party',
        arguments: {
          playlist_query: 'Friday House Party',
          energy_arc: 'build',
          transition_style: 'smooth_blend',
          clone_playlist: true,
          autoplay: true,
        },
      }),
    );
    assert.equal(started.status, 'party_started');
    const activePlaylist = started.activePlaylist as { uri: string; mixEnabled: boolean; cloned: boolean };
    assert.equal(activePlaylist.mixEnabled, true);
    assert.equal(activePlaylist.cloned, true);

    const summary = started.summary as { totalTracks: number; customTransitionsSaved: number };
    assert.equal(summary.totalTracks, 10);
    assert.equal(summary.customTransitionsSaved, 9);

    // 3b. Test quick_mix mid-song club mode (transitions only!)
    const quickMixed = parseToolJson(
      await client.callTool({
        name: 'start_party',
        arguments: {
          playlist_query: 'Rooftop Sunset',
          energy_arc: 'build',
          transition_style: 'quick_mix',
          target_track_play_sec: 55,
          fx_autopilot: 'off',
          clone_playlist: true,
          autoplay: false,
        },
      }),
    );
    assert.equal(quickMixed.status, 'party_ready');
    const qmTransitions = quickMixed.transitions as Array<{ audiblePlaySec?: number; cueOut?: string }>;
    assert.ok(qmTransitions.length >= 4);
    assert.ok(qmTransitions.every((t) => typeof t.audiblePlaySec === 'number' && t.audiblePlaySec <= 90));

    // 4. Inspect now playing
    const nowPlaying = parseToolJson(await client.callTool({ name: 'get_now_playing', arguments: {} }));
    assert.equal(nowPlaying.isPlaying, true);
    assert.equal(nowPlaying.contextUri, activePlaylist.uri);

    // 5. Inspect transition candidates & customize track 1 -> 2 transition
    const setlist = started.setlist as Array<{ uri: string; uid: string }>;
    const candResp = parseToolJson(
      await client.callTool({
        name: 'get_transition_candidates',
        arguments: { from_track_uri: setlist[0].uri, to_track_uri: setlist[1].uri },
      }),
    );
    assert.ok((candResp.candidateCount as number) >= 1);

    const edited = parseToolJson(
      await client.callTool({
        name: 'set_track_transition',
        arguments: {
          playlist_uri: activePlaylist.uri,
          track_position: 1,
          preferred_bars: 4,
          preset_rank: 1,
        },
      }),
    );
    assert.equal(edited.status, 'transition_updated');

    // 6. Steer live party mid-set into insane_club + insane FX autopilot
    const steered = parseToolJson(
      await client.callTool({
        name: 'steer_live_party',
        arguments: {
          energy_arc: 'peak',
          transition_style: 'insane_club',
          fx_autopilot: 'insane',
        },
      }),
    );
    assert.equal(steered.status, 'party_steered');

    // 6b. Trigger live mid-song DJ FX stunts (festival drop, CDJ loop roll, airhorn, spinback) & preview transition
    for (const stunt of ['bass_drop', 'beat_loop_roll', 'airhorn', 'vinyl_spinback', 'dub_siren'] as const) {
      const fxRes = parseToolJson(
        await client.callTool({
          name: 'trigger_dj_effect',
          arguments: { effect: stunt, bars: 2 },
        }),
      );
      assert.equal(fxRes.status, 'effect_triggered');
    }

    const fxStatus = parseToolJson(
      await client.callTool({
        name: 'get_party_fx_status',
        arguments: {},
      }),
    );
    assert.equal(fxStatus.autopilotEnabled, true);
    assert.equal(fxStatus.intensity, 'insane');

    const previewed = parseToolJson(
      await client.callTool({
        name: 'preview_transition',
        arguments: { playlist_uri: activePlaylist.uri, transition_number: 1 },
      }),
    );
    assert.equal(previewed.status, 'previewing_transition');

    // 7. Insert song request next & verify mixed transitions
    const inserted = parseToolJson(
      await client.callTool({
        name: 'insert_track_next',
        arguments: {
          track_query: 'Midnight City',
          transition_style: 'balanced',
        },
      }),
    );
    assert.equal(inserted.status, 'track_inserted_and_mixed');
    assert.equal(inserted.insertedAtPosition, 2);

    // 8. Skip to next track (which should now be Midnight City!)
    const skipped = parseToolJson(
      await client.callTool({
        name: 'playback_control',
        arguments: { action: 'next' },
      }),
    );
    assert.equal(skipped.trackName, 'Midnight City');

    // 9. Inspect final mixed playlist stats
    const inspected = parseToolJson(
      await client.callTool({
        name: 'inspect_playlist_mix',
        arguments: { playlist_uri: activePlaylist.uri },
      }),
    );
    assert.equal(inspected.trackCount, 11);
    assert.equal(inspected.mixEnabled, true);

    console.log('✓ Stdio MCP end-to-end tests passed (all 10 tools + party_dj prompt)');
  } finally {
    await client.close();
  }
}

async function testStreamableHttpMcp(): Promise<void> {
  const token = 'test-secret-party-token';
  const bridge = new MockSpotifyBridge();
  const { url, close } = await startStreamableHttpServer(bridge, {
    host: '127.0.0.1',
    port: 0,
    authToken: token,
  });

  try {
    // Health endpoint check
    const healthUrl = url.replace(/\/mcp$/, '/health');
    const healthRes = await fetch(healthUrl);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { service: string; spotify: { mode: string } };
    assert.equal(healthJson.service, 'spotify-party-mcp');
    assert.equal(healthJson.spotify.mode, 'mock');

    // Auth enforcement check (must reject without Bearer token)
    const unauthRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthRes.status, 401);

    // Authorized Streamable HTTP MCP client check
    const client = new Client({ name: 'test-http-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });

    await client.connect(transport);
    try {
      const started = parseToolJson(
        await client.callTool({
          name: 'start_party',
          arguments: {
            playlist_query: 'Rooftop Sunset',
            energy_arc: 'wave',
            transition_style: 'balanced',
          },
        }),
      );
      assert.equal(started.status, 'party_started');
      console.log('✓ Streamable HTTP MCP end-to-end tests passed (/health, 401 auth guard, authorized /mcp session)');
    } finally {
      await client.close();
    }
  } finally {
    await close();
  }
}

async function run(): Promise<void> {
  await testCamelotAndPlanner();
  await testStdioMcpEndToEnd();
  await testStreamableHttpMcp();
  console.log('\nAll spotify-party-mcp tests passed!');
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
