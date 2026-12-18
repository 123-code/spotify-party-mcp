# spotify-party-mcp

A universal **Model Context Protocol (MCP)** server that lets **any AI chat** (Antigravity, Claude Desktop / Claude Web & Mobile, ChatGPT Web, Cursor, Gemini CLI) control **Spotify Desktop's native Mix ("Remix") transitions** and live-DJ your playlists from chat.

> Say in chat: *"Go to my Friday House Party playlist and start the party — start smooth, build energy, and manage the song transitions."*

---

## How It Works

Spotify's native Mix transitions (`Fade`, `Rise`, `Blend`, beat-matched overlaps, and EQ curves) only live inside Spotify's desktop & mobile apps—not the public Web API.

`spotify-party-mcp` bridges any AI chat into your local Spotify Desktop app over Chrome DevTools Protocol (`localhost:9222`):

1. **Non-destructive party setlist:** Clones *Playlist X* into `Party Mix — <Name>` (configurable) so your original playlist stays untouched.
2. **Internal BPM & Camelot Key lookup:** Reads Spotify's internal `AUDIO_ATTRIBUTES_V2` (`222`) metadata—bypassing Spotify's deprecated public `/v1/audio-features` API.
3. **Harmonic + Energy Arc sequencing:** Uses Camelot wheel compatibility + BPM energy curves (`build`, `peak`, `wave`, `chill`, or `keep_order`) combined with Spotify's own beat-grid transition scores.
4. **Real Club Quick-Mix Mode (`quick_mix` — Native Transitions Only!):** Reads every track's sub-millisecond bar downbeats (`ext 217`) and 3-band `lows/mids/highs` waveform (`ext 237`) to skip boring intros and mix **mid-song** after ~55–75 seconds of each track's hottest chorus directly into the next anthem's drop—100% native Spotify Mix transitions with real-time tempo matching (`speedB = bpmA / bpmB`), Echo-Out (`#20`), Reverb-Wash (`#21`), and Resonant Filter Drops (`#18`/`#19`), saved straight onto your playlist so it plays anywhere (Mac, iPhone, AirPods, CarPlay) with zero background timers!
5. **Optional Live Mid-Song DJ FX (strictly playlist- & local-device-scoped):** Optional v5 beat-grid FX tools if requested on demand.
6. **Live Mid-Party Steering:** Locks everything up through the currently playing song and re-sequences/re-mixes upcoming tracks—or inserts song requests next with custom transitions in and out—without interrupting playback.

---

## Quick Start (Test Immediately Without Spotify Installed)

You can test every AI chat workflow right now using the built-in `--mock` dry-run engine (preloaded with 3 sample playlists: *Friday House Party*, *Rooftop Sunset*, *Late Night Latin & Club*):

```bash
npm install
npm test
```

Run as a local `stdio` MCP server in mock mode:
```bash
npm run start:mock
```

Or run as a Streamable HTTP MCP server (`http://127.0.0.1:3847/mcp`) in mock mode:
```bash
npm run start:http:mock
```

---

## Going Live With Spotify Desktop (macOS)

**No Spicetify patching required!** `spotify-party-mcp` resolves Spotify's internal `PlaylistMixingAPI` directly from stock Spotify Desktop over Chrome DevTools Protocol (and also works if you already use Spicetify).

1. Install **Spotify Desktop** (requires Spotify Premium for the Mix feature) and sign in once.
2. Launch Spotify Desktop in background DJ bridge mode:
   ```bash
   ./scripts/launch-spotify-dj.sh
   ```
   *(Optional: if you want Spicetify themes/DevTools menu too, you can also run `./scripts/setup-mac.sh`.)*
3. Connect your preferred AI chat below and verify with `check_spotify_status`.

---

## Connecting Any AI Chat

### Local AI Chats (Antigravity, Claude Desktop, Cursor, Gemini CLI)
Copy the `spotify-party` (live) or `spotify-party-mock` (dry-run) entry from [`configs/mcp-local-stdio.json`](configs/mcp-local-stdio.json) into your AI chat's MCP config:

```json
{
  "mcpServers": {
    "spotify-party": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/spotify-party-mcp/dist/index.js"
      ],
      "env": {
        "SPOTIFY_CDP_PORT": "9222"
      }
    }
  }
}
```

### Remote / Web / Mobile AI Chats (Claude.ai, ChatGPT Web)
Run the server over Streamable HTTP with a Bearer token and expose it over HTTPS via Cloudflare Tunnel:

```bash
./scripts/start-tunnel.sh           # Live Spotify mode
./scripts/start-tunnel.sh --mock    # Dry-run mock mode
```

Add the printed `https://<tunnel>.trycloudflare.com/mcp` URL (with the Bearer token) in your chat app's Custom MCP Connectors settings.

---

## Available MCP Tools

| Tool | What it does |
| :--- | :--- |
| `check_spotify_status` | Verifies Spotify Desktop CDP, `PlaylistMixingAPI`, and live 6-band DSP EQ readiness |
| `find_playlists` | Lists or searches playlists in your Spotify library |
| `inspect_playlist_mix` | Reads tracks + internal BPM, Camelot keys, Mix status, and mixed playtime |
| `start_party` | One-shot DJ launcher: sequences energy arc, turns Mix ON, programs transitions + optional `insane_club` Echo/Reverb/Filter FX & mid-song FX autopilot, hits Play |
| `get_transition_candidates` | Inspects Spotify's ranked beat-grid transition options & EQ/FX presets for a track pair |
| `set_track_transition` | Customizes a single transition (bars, explicit FX preset like `20` Echo-Out or `21` Reverb-Wash, cue ms, or reset to auto) |
| `preview_transition` | Jumps straight to 3s before any transition (`startAMs - 3s`) so you audition just the blend |
| `steer_live_party` | Mid-party vibe shift: locks current track and re-sequences + re-mixes all upcoming tracks & FX |
| `insert_track_next` | Searches a song request, inserts it right after the playing song, and mixes transitions in & out |
| `trigger_dj_effect` | Fires an immediate beat-synced mid-song DJ stunt (`bass_drop` w/ WebAudio riser + 909 snare roll + 808 boom, `beat_loop_roll` 1ms CDJ live vocal repeat, `airhorn` w/ ping-pong delay, `vinyl_spinback` wheel-up rewind, `dub_siren`, `filter_sweep`, `telephone_megaphone`, `beat_gate`, `pump_bounce`, `club_boost`, `reset_clean`) |
| `set_party_fx_autopilot` | Enables v4 waveform-drop-aware mid-song DJ FX (`off`, `club`, `hype`, `insane`) locked to real bar downbeats & root key |
| `get_party_fx_status` | Reads active mid-song FX state, detected BPM & root key, pre-mapped upcoming drop cues, and 6-band EQ dB curve |
| `get_now_playing` | Reads current track, timestamp, remaining time, and up-next track |
| `playback_control` | Play, pause, next, previous, or seek |

---

## Example Prompts to Type in Any AI Chat

- *"Go to my Friday House Party playlist and start the party — build the energy smoothly with 16-bar blends."*
- *"Switch the rest of the party to peak club energy with tight 4-bar drops."*
- *"Make the transition out of the current song a dramatic Rise preset."*
- *"Throw Daft Punk's One More Time up next and blend smoothly into it."*
- *"How much mixed playtime is left and what's coming up next?"*
