import type {
  BarEnergy,
  TrackStructure,
  TrackWithMixData,
  TransitionCandidate,
} from '../types.js';
import { harmonicCost } from './camelot.js';
import { pickInsaneClubPresetId } from './planner.js';

export interface QuickMixOptions {
  /** Target audible seconds per track before mixing out mid-song (default: 65s). */
  targetTrackPlaySec?: number;
  /** Default beatmatched overlap length in bars (default: 4; exact-key locks upgrade to 8). */
  defaultBars?: 4 | 8;
}

export interface QuickMixPlanEntry {
  from: TrackWithMixData;
  to: TrackWithMixData;
  candidate: TransitionCandidate;
  presetId: number;
  fromEntryMs: number;
  fromExitMs: number;
  toEntryMs: number;
  toDropMs: number;
  audiblePlaySec: number;
  note: string;
}

/**
 * Find the bar index where the track's first major drop/chorus kicks in (skipping slow/quiet intros).
 */
export function findFirstDropBar(bars: BarEnergy[]): number {
  if (bars.length < 12) return 0;
  const avgLow = bars.reduce((a, b) => a + b.low, 0) / bars.length;
  const avgEnergy = bars.reduce((a, b) => a + b.energy, 0) / bars.length;

  const scanLimit = Math.min(bars.length - 10, 28);
  let bestBar = 0;
  let bestScore = -Infinity;

  for (let b = 4; b <= scanLimit; b += 2) {
    // Check 4-bar block starting at b
    const post = bars.slice(b, Math.min(bars.length, b + 4));
    const pre = bars.slice(Math.max(0, b - 4), b);
    const postLow = post.reduce((s, x) => s + x.low, 0) / post.length;
    const postE = post.reduce((s, x) => s + x.energy, 0) / post.length;
    const preLow = pre.reduce((s, x) => s + x.low, 0) / Math.max(1, pre.length);
    const preE = pre.reduce((s, x) => s + x.energy, 0) / Math.max(1, pre.length);

    if (postLow < avgLow * 0.72 && postE < avgEnergy * 0.8) continue;

    const jumpLow = (postLow - preLow) / Math.max(4, avgLow);
    const jumpE = (postE - preE) / Math.max(10, avgEnergy);
    const phraseBonus = b % 4 === 0 ? 0.35 : 0;
    // Slight preference for catching the FIRST real drop rather than skipping half the song
    const earlinessBonus = -b * 0.025;
    const score = jumpLow * 1.6 + jumpE * 1.2 + phraseBonus + earlinessBonus;

    if (score > bestScore) {
      bestScore = score;
      bestBar = b;
    }
  }

  // If track comes in hot right from bar 0 (e.g. already >85% avg energy at bar 0-3),
  // use bar 4 so a 4-bar overlap starts cleanly at bar 0!
  const openingE = bars.slice(0, 4).reduce((s, x) => s + x.energy, 0) / 4;
  if (openingE >= avgEnergy * 0.88 && bestScore < 0.45) {
    return 4;
  }

  return bestBar;
}

/**
 * Find the cleanest mid-song phrase-aligned bar to mix OUT of Track A after ~targetPlaySec of fire.
 * Prefers exiting right after a high-energy 4- or 8-bar chorus cycle completes (or right into a breakdown).
 */
export function findMidSongExitBar(
  bars: BarEnergy[],
  entryBar: number,
  targetPlaySec: number,
  overlapBars: number,
): number {
  const maxSafeExit = Math.max(entryBar + 8, bars.length - overlapBars - 3);
  if (bars.length < 16 || entryBar >= maxSafeExit) {
    return Math.max(0, bars.length - overlapBars - 2);
  }

  const entryMs = bars[entryBar]?.startMs ?? 0;
  const targetMs = entryMs + targetPlaySec * 1000;
  const minMs = entryMs + Math.max(40, targetPlaySec - 18) * 1000;
  const maxMs = entryMs + (targetPlaySec + 18) * 1000;
  const avgEnergy = bars.reduce((a, b) => a + b.energy, 0) / bars.length;

  let bestBar = -1;
  let bestScore = -Infinity;

  for (let b = entryBar + 8; b <= maxSafeExit; b++) {
    const ms = bars[b].startMs;
    if (ms < minMs || ms > maxMs) continue;

    const prev4 = bars.slice(Math.max(0, b - 4), b);
    const next4 = bars.slice(b, Math.min(bars.length, b + 4));
    const prevE = prev4.reduce((s, x) => s + x.energy, 0) / prev4.length;
    const nextE = next4.reduce((s, x) => s + x.energy, 0) / next4.length;

    // Ideal DJ exit: we just finished a strong chorus (high prevE), aligned on a 4- or 8-bar phrase
    // from entryBar, right as the song dips into verse 2 / breakdown (nextE <= prevE)!
    const barsPlayed = b - entryBar;
    const phraseBonus = barsPlayed % 8 === 0 ? 1.1 : barsPlayed % 4 === 0 ? 0.65 : -0.4;
    const chorusFinishedBonus = (prevE / Math.max(10, avgEnergy)) * 0.9;
    const dipAfterChorusBonus = Math.max(-0.4, (prevE - nextE) / Math.max(10, avgEnergy)) * 1.1;
    const proximityPenalty = -Math.abs(ms - targetMs) / 14_000;

    const score = phraseBonus + chorusFinishedBonus + dipAfterChorusBonus + proximityPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestBar = b;
    }
  }

  if (bestBar >= 0) return bestBar;

  // Fallback: closest 4-bar phrase boundary to targetMs
  let closest = entryBar + 16;
  let closestDiff = Infinity;
  for (let b = entryBar + 8; b <= maxSafeExit; b += 4) {
    const diff = Math.abs(bars[b].startMs - targetMs);
    if (diff < closestDiff) {
      closestDiff = diff;
      closest = b;
    }
  }
  return Math.min(closest, maxSafeExit);
}

/**
 * Compute real club Quick-Mix transitions across an ordered setlist using each track's
 * real bar downbeats & 3-band waveform structure (Spotify extensions 217 + 237).
 *
 * Every transition cuts OUT mid-song (~55-80s) right after Chorus 1/2 and drops IN
 * phrase-aligned straight into the next song's iconic drop/chorus!
 */
export function buildQuickMixTransitions(
  orderedTracks: TrackWithMixData[],
  structures: Map<string, TrackStructure>,
  options?: QuickMixOptions,
): QuickMixPlanEntry[] {
  const targetPlaySec = options?.targetTrackPlaySec ?? 64;
  const defaultBars = options?.defaultBars ?? 4;
  const entries: QuickMixPlanEntry[] = [];

  // Track 0 starts from bar 0 (opener plays its iconic intro + chorus -> mixes out mid-song!)
  let currentEntryBar = 0;

  for (let i = 0; i < orderedTracks.length - 1; i++) {
    const trackA = orderedTracks[i];
    const trackB = orderedTracks[i + 1];
    const structA = structures.get(trackA.uri);
    const structB = structures.get(trackB.uri);
    const barsA = structA?.bars ?? [];
    const barsB = structB?.bars ?? [];

    const bpmA = structA?.exactBpm ?? trackA.bpm ?? 100;
    const bpmB = structB?.exactBpm ?? trackB.bpm ?? 100;
    const bpmRatio = Math.abs(bpmB - bpmA) / Math.min(bpmA, bpmB);
    const canBeatmatch = bpmRatio <= 0.088 && barsA.length >= 16 && barsB.length >= 16;

    // Exact harmonic key lock + tight BPM -> upgrade to a lush 8-bar club blend mid-song!
    const hCost =
      trackA.camelotKey && trackB.camelotKey ? harmonicCost(trackA.camelotKey, trackB.camelotKey) : 4;
    const overlapBars = canBeatmatch
      ? hCost <= 1 && bpmRatio <= 0.03
        ? 8
        : defaultBars
      : 2;

    const exitBarA = barsA.length >= 16
      ? findMidSongExitBar(barsA, currentEntryBar, targetPlaySec, overlapBars)
      : 0;
    const dropBarB = barsB.length >= 12 ? findFirstDropBar(barsB) : 0;

    let startAMs: number;
    let durationMs: number;
    let startBMs: number;
    let nextEntryBar: number;
    let toDropMs: number;

    if (canBeatmatch) {
      startAMs = barsA[exitBarA].startMs;
      const endBarA = Math.min(barsA.length - 1, exitBarA + overlapBars);
      durationMs = Math.max(3000, barsA[endBarA].startMs - startAMs);

      // Phrase-matched Drop Swap: start Track B exactly `overlapBars` BEFORE Track B's drop!
      // When Track A finishes echoing/filtering out, Track B's drop/chorus hits on Beat 1!
      const cueInBarB = Math.max(0, dropBarB - overlapBars);
      startBMs = barsB[cueInBarB]?.startMs ?? 0;
      toDropMs = barsB[dropBarB]?.startMs ?? startBMs;
      nextEntryBar = cueInBarB;
    } else {
      // Tempo-jump Echo-Out Drop (e.g. 85 BPM perreo -> 108 BPM electro-reggaeton):
      // Tight ~3.5s Echo-Out slam directly onto Beat 1 of Track B's drop!
      startAMs = barsA.length >= 16
        ? barsA[exitBarA].startMs
        : Math.min(trackA.durationMs - 10_000, (i === 0 ? 75_000 : 65_000));
      const beatMsA = 60_000 / bpmA;
      durationMs = Math.round(Math.min(4500, Math.max(2400, beatMsA * 4)));
      const cueInBarB = Math.max(0, dropBarB - 2);
      startBMs = barsB[cueInBarB]?.startMs ?? 0;
      toDropMs = barsB[dropBarB]?.startMs ?? startBMs;
      nextEntryBar = cueInBarB;
    }

    const fromEntryMs = barsA[currentEntryBar]?.startMs ?? 0;
    const audiblePlaySec = Math.max(15, Math.round((startAMs - fromEntryMs) / 1000));
    const bpmDelta = Math.round(bpmB - bpmA);

    // Choose crisp, club-grade Spotify native DSP transition preset (Echo-Out, Filter Drop, Reverb Wash, Bass Swap)
    const presetId = canBeatmatch
      ? hCost <= 1 && overlapBars === 8
        ? (i % 2 === 0 ? 19 : 22) // Filter Sweep Build & Drop or Hall Reverb Blend for 8-bar harmonic lock!
        : pickInsaneClubPresetId(i, bpmDelta, true)
      : 20; // Echo-Out + Filter Slam (#20) for big tempo jumps!

    const candidate: TransitionCandidate = {
      overlap: {
        startAMs,
        startBMs,
        durationMs,
        durationBars: canBeatmatch ? overlapBars : 0,
        speedA: 1,
        speedB: canBeatmatch ? Number((bpmA / bpmB).toFixed(6)) : 1,
        isBeatmatched: canBeatmatch,
      },
      computedScore: canBeatmatch ? 3.8 : 2.5,
      rankedPresets: [{ preset: { id: presetId }, computedScore: 3.8 }],
    };

    const note = canBeatmatch
      ? `${overlapBars}-bar mid-song beatmatched drop-swap (${Math.round(bpmA)} -> ${Math.round(bpmB)} BPM, ${hCost === 0 ? 'EXACT KEY' : hCost <= 1.5 ? 'harmonic' : 'energy shift'})`
      : `Echo-Out tempo jump (${Math.round(bpmA)} -> ${Math.round(bpmB)} BPM) straight into hook`;

    entries.push({
      from: trackA,
      to: trackB,
      candidate,
      presetId,
      fromEntryMs,
      fromExitMs: startAMs,
      toEntryMs: startBMs,
      toDropMs,
      audiblePlaySec,
      note,
    });

    currentEntryBar = nextEntryBar;
  }

  return entries;
}
