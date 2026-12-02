// What a device's pressure values are, for the live card: ADC mV (every
// board), or on TIA-CTL v2.0.F conductance in µS with Vref set by hand or by
// smart Vref -- and the Vref itself, which smart Vref moves while it runs.
//
// The frame's range TLV (spec/PROTOCOL.md 3.1) says how that very frame was
// read, Vref included, so it wins; status.range / status.vref are the
// fallback (older firmware, or before the first frame).
//
// Pure, no dependencies. The Desktop keeps a byte-identical copy in
// frontend/src/lib/readingMode.ts; both are tested with the same cases.

export type ReadingMode = 'raw' | 'conductance' | 'auto';

export interface ReadingModeView {
  mode: ReadingMode;
  unit: 'mV' | 'uS';
  /** Vref (mV); null on a board without a Vref DAC, or when it is not known. */
  vrefMv: number | null;
  /** vrefMv is this frame's own (it follows smart Vref live). */
  live: boolean;
  /** Rows at the rail in this frame (from the stream only). */
  saturatedRows: number | null;
}

function dict(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** frameRange: the frame's `range` (packet parser); status: the device's last status. */
export function readingModeOf(frameRange: unknown, status: unknown): ReadingModeView {
  const range = dict(frameRange);
  if (range.unit === 'mV' || range.unit === 'uS') {
    const unit = range.unit;
    return {
      mode: range.auto === true ? 'auto' : unit === 'uS' ? 'conductance' : 'raw',
      unit,
      vrefMv: finite(range.vref_mv),
      live: finite(range.vref_mv) !== null,
      saturatedRows: finite(range.saturated_rows),
    };
  }
  const s = dict(status);
  const vref = dict(s.vref);
  const statusRange = dict(s.range);
  const hasDac = vref.supported === true || (vref.supported === undefined && finite(vref.mv) !== null);
  // "virtual" (before firmware v2.2) was mV too.
  const mode: ReadingMode = hasDac && (statusRange.mode === 'conductance' || statusRange.mode === 'auto') ? statusRange.mode : 'raw';
  return {
    mode,
    unit: mode === 'raw' ? 'mV' : 'uS',
    vrefMv: hasDac && vref.ok !== false ? finite(vref.mv) : null,
    live: false,
    saturatedRows: null,
  };
}

/**
 * The card's one line, e.g. "Conductance µS · smart Vref 412 mV": `text`
 * looks up the app's strings by key (readingCard_<mode>, readingCardVref,
 * readingCardVrefManual, readingCardVrefSmart; {mv} for the value).
 */
export function readingModeText(view: ReadingModeView, text: (key: string) => string): string {
  const mv = view.vrefMv === null ? '--' : String(Math.round(view.vrefMv));
  const parts = [text(`readingCard_${view.mode}`)];
  if (view.mode === 'auto') parts.push(text('readingCardVrefSmart').replace('{mv}', mv));
  else if (view.mode === 'conductance') parts.push(text('readingCardVrefManual').replace('{mv}', mv));
  else if (view.vrefMv !== null) parts.push(text('readingCardVref').replace('{mv}', mv));
  return parts.join(' · ');
}
