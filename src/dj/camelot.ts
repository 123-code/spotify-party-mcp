import { CAMELOT_ORDER, type CamelotCode } from '../types.js';

const RANKS = new Map<string, number>(CAMELOT_ORDER.map((code, index) => [code, index]));

export function asCamelotCode(value: unknown): CamelotCode | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return RANKS.has(code) ? (code as CamelotCode) : null;
}

export function camelotRank(code: CamelotCode): number {
  return RANKS.get(code) ?? 0;
}

function parseCamelot(code: CamelotCode): { number: number; letter: string } {
  return { number: parseInt(code, 10), letter: code.slice(-1) };
}

/**
 * Directional harmonic distance on the Camelot wheel.
 * 0 = identical key, 1 = +/-1 step, 1.5 = relative major/minor,
 * 3 = +2 energy boost, higher = rougher key change.
 */
export function harmonicCost(from: CamelotCode, to: CamelotCode): number {
  const a = parseCamelot(from);
  const b = parseCamelot(to);
  const up = (b.number - a.number + 12) % 12;
  const steps = Math.min(up, 12 - up);

  if (a.letter === b.letter) {
    if (steps === 0) return 0;
    if (steps === 1) return 1;
    if (up === 2) return 3;
    if (steps === 2) return 4;
    return 5 + steps;
  }
  if (steps === 0) return 1.5;
  if (steps === 1) return 3.5;
  return 6 + steps;
}

export function describeHarmonicRelationship(from: CamelotCode | null, to: CamelotCode | null): string {
  if (!from || !to) return 'unknown key';
  const a = parseCamelot(from);
  const b = parseCamelot(to);
  const up = (b.number - a.number + 12) % 12;
  const steps = Math.min(up, 12 - up);

  if (a.letter === b.letter) {
    if (steps === 0) return `same key (${from})`;
    if (steps === 1) return `harmonic neighbor (${from} -> ${to})`;
    if (up === 2) return `+2 energy boost (${from} -> ${to})`;
    if (steps === 2) return `2-step shift (${from} -> ${to})`;
    return `key jump (${from} -> ${to})`;
  }
  if (steps === 0) return `relative major/minor (${from} -> ${to})`;
  if (steps === 1) return `diagonal mood shift (${from} -> ${to})`;
  return `key clash (${from} -> ${to})`;
}
