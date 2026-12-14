import type {
  BarPreference,
  EnergyArc,
  TrackWithMixData,
  TransitionCandidate,
  TransitionStyle,
} from '../types.js';
import { describeHarmonicRelationship, harmonicCost } from './camelot.js';

export function pairKey(aUri: string, bUri: string): string {
  return `${aUri}>${bUri}`;
}

export interface PlanOptions {
  energyArc: EnergyArc;
  transitionStyle: TransitionStyle;
  preferredBars?: 16 | 8 | 4;
  /** Pin the first N tracks (e.g. already played + currently playing track during live steering). */
  lockPrefixCount?: number;
  /** Pin a specific track UID to open the unlocked segment. */
  startTrackUid?: string;
}

export interface PlannedPair {
  from: TrackWithMixData;
  to: TrackWithMixData;
  candidate: TransitionCandidate | null;
  bpmDelta: number | null;
  harmonicNote: string;
}

export interface PartyPlan {
  orderedTracks: TrackWithMixData[];
  unmixableTracks: TrackWithMixData[];
  pairs: PlannedPair[];
  barPreference: BarPreference;
  summary: {
    totalTracks: number;
    beatmatchedPairs: number;
    nonBeatmatchedPairs: number;
    bpmRange: [number, number] | null;
  };
}

const SCORE_CEILING = 4;
const MIN_PREFERRED_SCORE = 3.0;
const NO_PREFERRED_LENGTH_COST = 5.5;
const NOT_BEATMATCHED_COST = 25;
const UNFETCHED_COST = 4;
const MAX_BEATMATCH_RATIO = 0.08;

export function resolveBarPreference(style: TransitionStyle, preferredBars?: 16 | 8 | 4): BarPreference {
  if (style === 'custom_bars' && preferredBars) return preferredBars;
  switch (style) {
    case 'smooth_blend':
      return 16;
    case 'balanced':
      return 8;
    case 'tight_drop':
      return 4;
    case 'auto':
    default:
      return 'auto';
  }
}

function beatmatchedCandidates(candidates: TransitionCandidate[]): TransitionCandidate[] {
  return candidates.filter((c) => c.overlap.isBeatmatched);
}

function bestOfBars(candidates: TransitionCandidate[], bars: number): TransitionCandidate | null {
  let best: TransitionCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.overlap.durationBars !== bars) continue;
    if (
      !best ||
      candidate.computedScore > best.computedScore ||
      (candidate.computedScore === best.computedScore &&
        (candidate.overlap.startBMs ?? 0) < (best.overlap.startBMs ?? 0))
    ) {
      best = candidate;
    }
  }
  return best;
}

export function pickTransitionCandidate(
  candidates: TransitionCandidate[],
  preference: BarPreference,
): TransitionCandidate | null {
  if (!candidates.length) return null;
  const usable = beatmatchedCandidates(candidates);
  if (usable.length === 0) return candidates[0] ?? null;
  if (preference === 'auto') return usable[0] ?? null;

  const exact = bestOfBars(usable, preference);
  if (exact && exact.computedScore >= MIN_PREFERRED_SCORE) return exact;

  const half = preference > 4 ? bestOfBars(usable, preference / 2) : null;
  if (half) return half;

  return exact ?? usable[0] ?? null;
}

function pairTransitionCost(
  from: TrackWithMixData,
  to: TrackWithMixData,
  candidatesMap: Map<string, TransitionCandidate[]>,
  preference: BarPreference,
): number {
  const candidates = candidatesMap.get(pairKey(from.uri, to.uri));
  if (!candidates) {
    if (from.bpm && to.bpm) {
      const ratio = Math.abs(to.bpm - from.bpm) / Math.min(from.bpm, to.bpm);
      if (ratio > MAX_BEATMATCH_RATIO) return NOT_BEATMATCHED_COST;
    }
    return UNFETCHED_COST;
  }

  const usable = beatmatchedCandidates(candidates);
  if (usable.length === 0) return NOT_BEATMATCHED_COST;
  if (preference === 'auto') return Math.max(0, SCORE_CEILING - usable[0].computedScore);

  const exact = bestOfBars(usable, preference);
  if (exact && exact.computedScore >= MIN_PREFERRED_SCORE) {
    return Math.max(0, SCORE_CEILING - exact.computedScore);
  }
  const half = preference > 4 ? bestOfBars(usable, preference / 2) : null;
  return NO_PREFERRED_LENGTH_COST + (half ? Math.max(0, SCORE_CEILING - half.computedScore) : 1);
}

function tempoStepCost(fromBpm: number, toBpm: number, arc: EnergyArc): number {
  const delta = toBpm - fromBpm;
  const absDelta = Math.abs(delta);
  switch (arc) {
    case 'build':
      // Reward gentle climbs, penalize drops
      return absDelta * 0.35 + (delta < 0 ? -delta * 0.3 : 0);
    case 'peak':
      // Keep tempos tightly clustered, penalize steep drops
      return absDelta * 0.45 + (delta < -3 ? (-delta - 3) * 0.35 : 0);
    case 'chill':
      // Strongly prefer minimal BPM drift in either direction
      return absDelta * 0.55;
    case 'wave':
      // Allow controlled rises and deliberate breathers
      return absDelta * 0.3;
    case 'keep_order':
    default:
      return absDelta * 0.35;
  }
}

/** Position-dependent target BPM curve normalized over [0, 1] progress through the set. */
function targetProgressBpm(progress: number, minBpm: number, maxBpm: number, arc: EnergyArc): number {
  const span = maxBpm - minBpm;
  if (span <= 0) return minBpm;
  switch (arc) {
    case 'build':
      return minBpm + span * Math.pow(progress, 0.85);
    case 'peak':
      // Fast ramp into high energy and hold near top
      return minBpm + span * (0.65 + 0.35 * Math.sin(progress * Math.PI));
    case 'wave': {
      // Classic 2-wave DJ arc: warm-up -> peak 1 (0.35) -> dip (0.55) -> peak 2 (0.85) -> outro
      const wave =
        progress < 0.35
          ? (progress / 0.35) * 0.85
          : progress < 0.55
            ? 0.85 - ((progress - 0.35) / 0.2) * 0.35
            : progress < 0.85
              ? 0.5 + ((progress - 0.55) / 0.3) * 0.5
              : 1.0 - ((progress - 0.85) / 0.15) * 0.25;
      return minBpm + span * wave;
    }
    case 'chill':
      // Gentle arch centered in lower-mid tempo band
      return minBpm + span * (0.2 + 0.35 * Math.sin(progress * Math.PI));
    case 'keep_order':
    default:
      return minBpm + span * progress;
  }
}

/**
 * Selects which track pairs should have their Spotify transition candidates fetched
 * prior to planning (all pairs for <=45 tracks; top harmonic/BPM successors for huge sets).
 */
export function selectCandidatePairsToFetch(
  tracks: TrackWithMixData[],
  maxPairs = 1600,
): Array<{ aUri: string; bUri: string; speedA: number; speedB: number }> {
  const mixable = tracks.filter((t) => t.bpm !== null && t.camelotKey !== null);
  const n = mixable.length;
  if (n < 2) return [];

  const pairs: Array<{ aUri: string; bUri: string; speedA: number; speedB: number }> = [];
  const seen = new Set<string>();

  const maxSuccessors = Math.min(n - 1, Math.max(8, Math.floor(maxPairs / n)));

  for (let i = 0; i < n; i++) {
    const a = mixable[i];
    const scored = mixable
      .filter((_, j) => j !== i)
      .map((b) => ({
        b,
        cost:
          (a.camelotKey && b.camelotKey ? harmonicCost(a.camelotKey, b.camelotKey) : 4) +
          (a.bpm && b.bpm ? Math.abs(b.bpm - a.bpm) * 0.4 : 4),
      }))
      .sort((x, y) => x.cost - y.cost)
      .slice(0, maxSuccessors);

    for (const { b } of scored) {
      const key = pairKey(a.uri, b.uri);
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ aUri: a.uri, bUri: b.uri, speedA: a.speed, speedB: b.speed });
    }
  }
  return pairs;
}

/** Deterministic PRNG (Mulberry32) so planning is reproducible and testable. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function planPartySet(
  tracks: TrackWithMixData[],
  candidatesMap: Map<string, TransitionCandidate[]>,
  options: PlanOptions,
): PartyPlan {
  const barPreference = resolveBarPreference(options.transitionStyle, options.preferredBars);
  const lockCount = Math.max(0, Math.min(options.lockPrefixCount ?? 0, tracks.length));

  const lockedPrefix = tracks.slice(0, lockCount);
  const unlocked = tracks.slice(lockCount);

  let orderedUnlocked: TrackWithMixData[];
  let unmixableTracks: TrackWithMixData[] = [];

  if (options.energyArc === 'keep_order' || unlocked.length <= 2) {
    orderedUnlocked = [...unlocked];
  } else {
    const mixable = unlocked.filter((t) => t.bpm !== null && t.camelotKey !== null);
    unmixableTracks = unlocked.filter((t) => t.bpm === null || t.camelotKey === null);

    if (mixable.length <= 2) {
      orderedUnlocked = [...mixable, ...unmixableTracks];
    } else {
      const bpms = mixable.map((t) => t.bpm as number);
      const minBpm = Math.min(...bpms);
      const maxBpm = Math.max(...bpms);

      // Anchor into locked prefix if live-steering mid-party
      const anchorTrack = lockedPrefix.length > 0 ? lockedPrefix[lockedPrefix.length - 1] : null;
      const pinFirstIndex = options.startTrackUid
        ? mixable.findIndex((t) => t.uid === options.startTrackUid)
        : -1;

      const edgeCost = (a: TrackWithMixData, b: TrackWithMixData): number => {
        const hCost = a.camelotKey && b.camelotKey ? harmonicCost(a.camelotKey, b.camelotKey) * 1.4 : 4;
        const tCost = a.bpm && b.bpm ? tempoStepCost(a.bpm, b.bpm, options.energyArc) : 4;
        const mCost = pairTransitionCost(a, b, candidatesMap, barPreference);
        return hCost + tCost + mCost;
      };

      const evaluateOrder = (order: TrackWithMixData[]): number => {
        let total = 0;
        if (anchorTrack && order.length > 0) {
          total += edgeCost(anchorTrack, order[0]) * 1.5;
        }
        const denom = Math.max(1, order.length - 1);
        for (let i = 0; i < order.length; i++) {
          const track = order[i];
          if (track.bpm !== null) {
            const target = targetProgressBpm(i / denom, minBpm, maxBpm, options.energyArc);
            total += Math.abs(track.bpm - target) * 0.22;
          }
          if (i < order.length - 1) {
            total += edgeCost(track, order[i + 1]);
          }
        }
        return total;
      };

      // Initial seed order sorted by BPM direction matching the arc
      const baseOrder = [...mixable];
      if (pinFirstIndex > 0) {
        const [pinned] = baseOrder.splice(pinFirstIndex, 1);
        baseOrder.unshift(pinned);
      } else if (options.energyArc === 'peak') {
        baseOrder.sort((a, b) => (b.bpm ?? 0) - (a.bpm ?? 0));
      } else {
        baseOrder.sort((a, b) => (a.bpm ?? 0) - (b.bpm ?? 0));
      }

      const fixedHead = pinFirstIndex >= 0 ? 1 : 0;
      const rand = mulberry32(42 + mixable.length * 1337);
      let globalBest = [...baseOrder];
      let globalBestCost = evaluateOrder(globalBest);

      const restarts = 5;
      const stepsPerRestart = Math.min(2500, Math.max(400, mixable.length * 90));

      for (let r = 0; r < restarts; r++) {
        const current = [...baseOrder];
        if (r > 0) {
          // Shuffle movable portion for restart diversity
          for (let i = current.length - 1; i > fixedHead; i--) {
            const j = fixedHead + Math.floor(rand() * (i - fixedHead + 1));
            [current[i], current[j]] = [current[j], current[i]];
          }
        }
        let currentCost = evaluateOrder(current);

        for (let step = 0; step < stepsPerRestart; step++) {
          const progress = step / stepsPerRestart;
          const temp = 6 * Math.pow(0.002, progress);
          const span = current.length - fixedHead;
          if (span < 2) break;

          const i = fixedHead + Math.floor(rand() * span);
          let j = fixedHead + Math.floor(rand() * span);
          if (i === j) j = fixedHead + ((j - fixedHead + 1) % span);

          // Alternate between swap and 2-opt segment reversal
          const useReverse = rand() < 0.45 && Math.abs(i - j) >= 2;
          const lo = Math.min(i, j);
          const hi = Math.max(i, j);

          if (useReverse) {
            for (let l = lo, h = hi; l < h; l++, h--) {
              [current[l], current[h]] = [current[h], current[l]];
            }
          } else {
            [current[lo], current[hi]] = [current[hi], current[lo]];
          }

          const nextCost = evaluateOrder(current);
          const delta = nextCost - currentCost;

          if (delta <= 0 || rand() < Math.exp(-delta / temp)) {
            currentCost = nextCost;
            if (currentCost < globalBestCost) {
              globalBestCost = currentCost;
              globalBest = [...current];
            }
          } else {
            // Revert move
            if (useReverse) {
              for (let l = lo, h = hi; l < h; l++, h--) {
                [current[l], current[h]] = [current[h], current[l]];
              }
            } else {
              [current[lo], current[hi]] = [current[hi], current[lo]];
            }
          }
        }
      }

      orderedUnlocked = [...globalBest, ...unmixableTracks];
    }
  }

  const orderedTracks = [...lockedPrefix, ...orderedUnlocked];
  const pairs: PlannedPair[] = [];
  let beatmatchedPairs = 0;
  let nonBeatmatchedPairs = 0;

  for (let i = 0; i < orderedTracks.length - 1; i++) {
    const from = orderedTracks[i];
    const to = orderedTracks[i + 1];
    const candidates = candidatesMap.get(pairKey(from.uri, to.uri)) ?? [];
    const candidate = pickTransitionCandidate(candidates, barPreference);
    if (candidate?.overlap.isBeatmatched) {
      beatmatchedPairs++;
    } else {
      nonBeatmatchedPairs++;
    }
    pairs.push({
      from,
      to,
      candidate,
      bpmDelta: from.bpm !== null && to.bpm !== null ? to.bpm - from.bpm : null,
      harmonicNote: describeHarmonicRelationship(from.camelotKey, to.camelotKey),
    });
  }

  const allBpms = orderedTracks.map((t) => t.bpm).filter((b): b is number => b !== null);
  const bpmRange: [number, number] | null =
    allBpms.length > 0 ? [Math.min(...allBpms), Math.max(...allBpms)] : null;

  return {
    orderedTracks,
    unmixableTracks,
    pairs,
    barPreference,
    summary: {
      totalTracks: orderedTracks.length,
      beatmatchedPairs,
      nonBeatmatchedPairs,
      bpmRange,
    },
  };
}
