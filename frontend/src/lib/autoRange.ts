// The Live page's "Auto" colour range: follows how hard the pads are pressed,
// so a light touch in conductance (µS) mode is not lost in a 300–4990 scale.
//
// The low end is fixed by the unit (mV: 300, the no-touch baseline; µS: 0).
// The high end widens at once when a larger value comes (the frame's peak
// × 1.15, so the scale never saturates), and after a release narrows slowly
// (the peak it follows halves every 3 s). It is rounded to a step of 50/100
// and only narrows once the need falls under 70% of it (or back to the
// minimum once released), so the numbers on the
// colour scale do not flicker; a minimum span keeps the noise of an idle
// sensor from being painted as pressure.
//
// Pure, no dependencies. The Desktop keeps a byte-identical copy in
// frontend/src/lib/autoRange.ts; both are tested with the same cases.

export type RangeUnit = 'mV' | 'uS';

export interface ValueRange {
  min: number;
  max: number;
}

export interface AutoRangeState {
  unit: RangeUnit;
  /** The followed peak (decays after a release). */
  peak: number;
  /** The range's high end as shown. */
  max: number;
  /** Time of the last step (ms); null before the first. */
  atMs: number | null;
}

export const AUTO_RANGE_FLOOR: Readonly<Record<RangeUnit, number>> = { mV: 300, uS: 0 };
export const AUTO_RANGE_MIN_SPAN: Readonly<Record<RangeUnit, number>> = { mV: 500, uS: 200 };
export const AUTO_RANGE_CEILING: Readonly<Record<RangeUnit, number>> = { mV: 4990, uS: 1_000_000 };
export const AUTO_RANGE_HALF_LIFE_MS = 3000;
export const AUTO_RANGE_HEADROOM = 1.15;
export const AUTO_RANGE_SHRINK_BELOW = 0.7;

function niceCeil(value: number, floor: number): number {
  const span = value - floor;
  const step = span <= 1000 ? 50 : 100;
  return floor + Math.ceil(span / step) * step;
}

function targetMax(peak: number, unit: RangeUnit): number {
  const floor = AUTO_RANGE_FLOOR[unit];
  const wanted = Math.max(floor + AUTO_RANGE_MIN_SPAN[unit], floor + (peak - floor) * AUTO_RANGE_HEADROOM);
  return Math.min(AUTO_RANGE_CEILING[unit], niceCeil(wanted, floor));
}

export function initialAutoRange(unit: RangeUnit): AutoRangeState {
  const floor = AUTO_RANGE_FLOOR[unit];
  return { unit, peak: floor, max: floor + AUTO_RANGE_MIN_SPAN[unit], atMs: null };
}

/**
 * One step: `frameMax` is the largest value now shown (all selected devices),
 * null when there is none. A change of unit starts over.
 */
export function stepAutoRange(state: AutoRangeState, frameMax: number | null, unit: RangeUnit, nowMs: number): AutoRangeState {
  const base = state.unit === unit ? state : initialAutoRange(unit);
  const floor = AUTO_RANGE_FLOOR[unit];
  const dt = base.atMs === null ? 0 : Math.max(0, nowMs - base.atMs);
  const decayed = floor + (base.peak - floor) * Math.pow(0.5, dt / AUTO_RANGE_HALF_LIFE_MS);
  const value = frameMax !== null && Number.isFinite(frameMax) ? frameMax : floor;
  const peak = Math.max(floor, decayed, value);
  const target = targetMax(peak, unit);
  let max = base.max;
  if (target > max) max = target;
  else if (target - floor < (max - floor) * AUTO_RANGE_SHRINK_BELOW) max = target;
  // Fully released: back to the minimum span (the 70% rule alone stops one step short).
  else if (target === floor + AUTO_RANGE_MIN_SPAN[unit]) max = target;
  return { unit, peak, max, atMs: nowMs };
}

export function autoRangeOf(state: AutoRangeState): ValueRange {
  return { min: AUTO_RANGE_FLOOR[state.unit], max: state.max };
}

/** Largest finite value of a frame's values (rows or a flat list); null when there is none. */
export function frameMaxOf(values: ReadonlyArray<number | ReadonlyArray<number>> | null | undefined): number | null {
  if (!values) return null;
  let best: number | null = null;
  for (const item of values) {
    if (typeof item === 'number') {
      if (Number.isFinite(item) && (best === null || item > best)) best = item;
    } else if (item) {
      for (const v of item) if (Number.isFinite(v) && (best === null || v > best)) best = v;
    }
  }
  return best;
}

/** The Live page's range choice, as kept between runs: "auto" (the default) or a fixed range. */
export type RangeChoice = 'auto' | ValueRange;

/** A stored choice; anything unreadable is "auto". */
export function normalizeRangeChoice(value: unknown): RangeChoice {
  if (value && typeof value === 'object') {
    const { min, max } = value as Record<string, unknown>;
    if (typeof min === 'number' && typeof max === 'number' && Number.isFinite(min) && Number.isFinite(max) && min >= 0 && max > min && max <= AUTO_RANGE_CEILING.uS) {
      return { min, max };
    }
  }
  return 'auto';
}
