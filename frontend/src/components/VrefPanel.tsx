import { useEffect, useState } from "react";

import { useI18n } from "../i18n";
import { rsSpreadFraction, summarizeSweep, sweepCsv, sweepRsProblem, type SweepCalibration, type SweepStep, type SweepSummary } from "../lib/vrefSweep";
import { rfbBoard, rfbRowPin } from "../lib/rfbLayout";
import { RfbBoardMap } from "./RfbBoardMap";
import { Select } from "./Select";
import { Toggle } from "./Switch";
import { ChoiceSegment } from "./callout/ChoiceSegment";

// v2.0.F: the Vref DAC, the calibration switch, the measured Rfb per row, the
// range mode and the Vref sweep. The firmware owns every rule (ceiling,
// safe value, what needs a measured Rfb); this only asks and shows the answer.

type PanelRun = (
  label: string,
  payload: Record<string, unknown>,
  timeoutMs?: number,
  options?: { waitForLock?: boolean; background?: boolean },
) => Promise<{ queued?: unknown; result?: Record<string, unknown> | null }>;

type Props = {
  disabled: boolean;
  vref: Record<string, unknown>;
  range: Record<string, unknown>;
  /** matrix_layout.analog_pins as "1,2,3": the firmware's Rfb rows follow it. */
  analogPins: string;
  run: PanelRun;
  /** Developer mode: the adaptive readout on its own (fixed Vref) is offered only then. */
  devMode?: boolean;
};

type RfbRow = { row: number; off_mv: number; on_mv: number; rfb_ohm: number; offset_mv?: number; method?: string; status: string; c_extrapolated_from_mv?: number };
type SweepResult = { rows: number; cols: number; steps: SweepStep[]; calibration: SweepCalibration; fallbackRfbOhm: number };

const SAFE_VREF_MV = 330;
// The firmware's floor (kVrefMinMv): 100 mV until v2.12.0-beta.7, which refuses less itself.
const MIN_VREF_MV = 50;
// The firmware's defaults (VrefPolicy.h): the ceiling, and where the GPIO45
// strap starts to be at risk on a reset that skips the shutdown handler.
const DEFAULT_LIMIT_MV = 700;
const STRAP_MARGIN_MV = 700;
const STRAP_RISK_MV = 800;
// kVrefAbsoluteMaxMv: the most the firmware lets the operator ask for.
const VREF_MAX_MV = 2000;
// set_range col_series_ohm (firmware v2.12.0-beta.8): the v2.0.F default and the most it takes.
const SERIES_DEFAULT_OHM = 25;
const SERIES_MAX_OHM = 200;

type VrefZone = "auto" | "safe" | "raised" | "near" | "risk" | "unknown";
// raw = ADC mV (every board's way); conductance = µS from the measured Rfb;
// auto = conductance with auto range. "virtual" (before firmware v2.2) is gone.
type RangeModeName = "raw" | "conductance" | "auto";
const RANGE_MODES: RangeModeName[] = ["raw", "conductance", "auto"];

// verifiedCeiling: the firmware's GPIO45 strap check found D13 free up to this
// Vref (vref.strap, state clear / loaded); below it a reset always boots.
function vrefZone(mv: number | null, mode: string, verifiedCeiling: number | null = null): VrefZone {
  if (mode === "auto") return "auto";
  if (mv === null) return "unknown";
  if (Math.abs(mv - SAFE_VREF_MV) <= 5) return "safe";
  if (mv < STRAP_MARGIN_MV || (verifiedCeiling !== null && mv <= verifiedCeiling)) return "raised";
  if (mv < STRAP_RISK_MV) return "near";
  return "risk";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function kOhm(value: number | null): string {
  return value === null || value <= 0 ? "-" : `${(value / 1000).toFixed(2)} kΩ`;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Revoked right after click(), some browsers cancel the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// A number typed in a field, or null when the field is empty or not a number
// (Number("") is 0, which would be sent to the device as a real value).
function fieldNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

// How long a command's own answer outranks the page's status: long enough to
// cover a status poll that was already on its way, not forever.
const ANSWER_FRESH_MS = 10_000;

export function VrefPanel({ disabled, vref: vrefProp, range: rangeProp, analogPins, run, devMode = false }: Props) {
  const { t } = useI18n();
  // What the device last answered to a command here. The page's own status can
  // lag a command (a status poll lands in between, a relay drops a field), and a
  // Rfb that was just measured must unlock the range modes at once.
  const [answeredVref, setAnsweredVref] = useState<{ at: number; value: Record<string, unknown> } | null>(null);
  const [answeredRange, setAnsweredRange] = useState<{ at: number; value: Record<string, unknown> } | null>(null);
  const now = Date.now();
  const vref = answeredVref && now - answeredVref.at < ANSWER_FRESH_MS ? { ...vrefProp, ...answeredVref.value } : vrefProp;
  const range = answeredRange && now - answeredRange.at < ANSWER_FRESH_MS ? { ...rangeProp, ...answeredRange.value } : rangeProp;
  const currentMv = num(vref.mv);
  const limitMv = num(vref.limit_mv);
  // The operator's ceiling (limit_mv is the one in force: it holds the strap
  // ceiling too). Firmware before the strap guard reports only limit_mv.
  const limitSetMv = num(vref.limit_set_mv) ?? limitMv;
  const strap = vref.strap && typeof vref.strap === "object" ? (vref.strap as Record<string, unknown>) : null;
  const strapState = strap && typeof strap.state === "string" ? strap.state : null;
  const strapCeilingMv = strap ? num(strap.ceiling_mv) : null;
  const strapLoadNs = strap ? num(strap.load_nS) : null;
  const strapVerifiedMv = (strapState === "clear" || strapState === "loaded") && strapCeilingMv !== null ? strapCeilingMv : null;
  // D13 is not a scanned column: Vref may go past 700 mV once the firmware has
  // checked D13 (it only checks while the operator's limit is above 700 mV).
  const strapOpen = strapState !== null && strapState !== "column_selected";
  const calibrationOn = vref.calibration_on === true;
  const modeNow: RangeModeName = range.mode === "conductance" || range.mode === "auto" ? range.mode : "raw";
  const leakNow = range.leak_compensation !== false;
  const rfbTable = Array.isArray(range.rfb_ohm) ? (range.rfb_ohm as unknown[]).map((v) => num(v) ?? 0) : [];
  const rfbOffsets = Array.isArray(range.offset_mv) ? (range.offset_mv as unknown[]).map((v) => num(v) ?? 0) : [];
  const rfbStatuses = Array.isArray(range.rfb_status) ? (range.rfb_status as unknown[]).map((v) => (typeof v === "string" ? v : "")) : [];
  const autoCeilingMv = num(range.auto_ceiling_mv);
  // v2.9: what holds auto range down, and how far the table reaches.
  const autoCeilingBy = typeof range.auto_ceiling_by === "string" ? range.auto_ceiling_by : null;
  const calTableTopMv = num(range.cal_table_top_mv);
  // v2.11: same-frame re-reads (set_range auto_policy). Only the v2 rule is
  // offered; Apply also brings a device left on the legacy rule back to v2.
  const autoPolicy = range.auto_policy && typeof range.auto_policy === "object" ? (range.auto_policy as Record<string, unknown>) : null;
  const ruleNow: "v2" | "legacy" = autoPolicy?.rule === "legacy" ? "legacy" : "v2";
  const hdrNow = autoPolicy?.hdr !== false;
  // v2.12: the adaptive readout (set_readout). Firmware without it has no
  // range.readout, and then the switch is not offered.
  const readout = range.readout && typeof range.readout === "object" ? (range.readout as Record<string, unknown>) : null;
  const adaptiveNow = readout?.adaptive === true;
  const knownRows = num(range.rfb_known_rows) ?? 0;
  // Firmware with the per-Vref calibration table reports cal_table_rows; older
  // firmware computes conductance from Rfb alone, so there Rfb is enough.
  const calTableRows = num(range.cal_table_rows);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [vrefDraft, setVrefDraft] = useState("330");
  const [limitDraft, setLimitDraft] = useState("700");
  const [measureVref, setMeasureVref] = useState("");
  const [rfbRows, setRfbRows] = useState<RfbRow[] | null>(null);
  const [usbPowerWarning, setUsbPowerWarning] = useState(false);

  // The table's rows: this measurement's answer, else what the status holds.
  const rfbDisplay: RfbRow[] = rfbRows ?? rfbTable.map((value, row) => ({ row, off_mv: 0, on_mv: 0, rfb_ohm: value, offset_mv: rfbOffsets[row], status: rfbStatuses[row] || (value > 0 ? "ok" : "") }));
  // Rfb0-13 on the back of the board; rows follow the matrix layout.
  const pinList = analogPins.split(",").map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0);
  const board = rfbBoard(pinList.length ? pinList : null, rfbDisplay.map((item) => item.rfb_ohm), rfbDisplay.map((item) => item.status));
  // t() with {name} placeholders filled in.
  const tv = (key: string, vars?: Readonly<Record<string, unknown>>) =>
    Object.entries(vars ?? {}).reduce((text, [name, value]) => text.split(`{${name}}`).join(String(value)), t(key));

  const [leakDraft, setLeakDraft] = useState(leakNow);
  // The reading mode is chosen from a menu and sent with Apply.
  const [modeDraft, setModeDraft] = useState<RangeModeName>(modeNow);
  const [sweepStart, setSweepStart] = useState("100");
  const [sweepStop, setSweepStop] = useState("700");
  const [sweepStep, setSweepStep] = useState("100");
  const [sweepSettle, setSweepSettle] = useState("150");
  const [sweepSolderedRfb, setSweepSolderedRfb] = useState("");
  const [sweep, setSweep] = useState<SweepResult | null>(null);

  const [adaptiveDraft, setAdaptiveDraft] = useState(adaptiveNow);
  useEffect(() => { setAdaptiveDraft(adaptiveNow); }, [adaptiveNow]);
  const [hdrDraft, setHdrDraft] = useState(hdrNow);
  useEffect(() => { setHdrDraft(hdrNow); }, [hdrNow]);
  // v2.12.0-beta.8: the column's series resistance taken off conductance (null: older firmware).
  const seriesNow = num(range.col_series_ohm);
  const [seriesDraft, setSeriesDraft] = useState(seriesNow !== null ? String(seriesNow) : "");
  useEffect(() => { if (seriesNow !== null) setSeriesDraft(String(seriesNow)); }, [seriesNow]);
  useEffect(() => { setLeakDraft(leakNow); }, [leakNow]);
  useEffect(() => { setModeDraft(modeNow); }, [modeNow]);
  useEffect(() => { if (currentMv !== null) setVrefDraft(String(currentMv)); }, [currentMv]);
  useEffect(() => { if (limitSetMv !== null) setLimitDraft(String(limitSetMv)); }, [limitSetMv]);

  // retry: an error the device clears by itself (the D13 check runs every 2 s).
  async function send(name: string, label: string, payload: Record<string, unknown>, timeoutMs = 20000, retry?: { error: string; tries: number; delayMs: number }) {
    setBusy(name);
    setError(null);
    try {
      let response = await run(label, { command: name, ...payload }, timeoutMs, { waitForLock: true });
      for (let attempt = 0; retry && attempt < retry.tries && response.result?.error === retry.error; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, retry.delayMs));
        response = await run(label, { command: name, ...payload }, timeoutMs, { waitForLock: true });
      }
      const result = response.result;
      if (!result || result.status === "error" || result.ok === false) {
        throw new Error(String(result?.error || result?.message || "no_response"));
      }
      if (result.vref && typeof result.vref === "object") setAnsweredVref({ at: Date.now(), value: result.vref as Record<string, unknown> });
      if (result.range && typeof result.range === "object") setAnsweredRange({ at: Date.now(), value: result.range as Record<string, unknown> });
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(
        message === "calibration_required" || message === "range_rfb_required"
          ? t("rangeNeedsRfb")
          : message === "vref_above_strap_ceiling"
            ? t("vrefAboveStrapCeiling")
            : message,
      );
      return null;
    } finally {
      setBusy(null);
    }
  }

  const working = disabled || busy !== null;
  const eepromMv = num(vref.eeprom_mv);
  const saturatedRows = num(range.saturated_rows);
  // A table that came back from this very measurement counts even if `range` did not.
  const rfbValid = knownRows > 0 || (rfbRows?.some((row) => row.rfb_ohm > 0) ?? false);
  // What conductance and auto range need: the calibration table (rfb_measure).
  const calibrated = calTableRows !== null ? calTableRows > 0 : rfbValid;
  // v2.12.0-beta.9: a calibration older firmware made, without the low-end correction.
  const calOutdated = calibrated && range.calibration_outdated === true;

  // Sends with the numbers typed; an empty or non-numeric field stops here.
  function numbers(fields: Record<string, string>): Record<string, number> | null {
    const out: Record<string, number> = {};
    for (const [key, text] of Object.entries(fields)) {
      const value = fieldNumber(text);
      if (value === null) {
        setError(t("fieldNumberRequired"));
        return null;
      }
      out[key] = value;
    }
    return out;
  }

  async function sendNumbers(name: string, label: string, fields: Record<string, string>, extra: Record<string, unknown> = {}) {
    const values = numbers(fields);
    if (values === null) return null;
    return send(name, label, { ...extra, ...values });
  }

  async function applyVref() {
    const mv = fieldNumber(vrefDraft);
    if (mv === null) {
      setError(t("fieldNumberRequired"));
      return;
    }
    const payload: Record<string, number> = { mv };
    // Above the operator's limit: raise it in the same command. The firmware
    // then checks D13 within ~2 s and only lets Vref past 700 mV once it is free.
    if (strapOpen && limitSetMv !== null && mv > limitSetMv) payload.limit_mv = Math.min(VREF_MAX_MV, Math.ceil(mv / 10) * 10);
    await send("set_vref", t("vrefApply"), payload, 20000, strapOpen ? { error: "vref_above_strap_ceiling", tries: 3, delayMs: 2500 } : undefined);
  }

  async function applyMode() {
    if (modeDraft !== "raw" && !calibrated) return;
    if (modeDraft === modeNow) return;
    // Auto range carries the adaptive readout (firmware v2.12.0-beta.7 turns it on
    // by itself; sent along for the betas before it).
    await send("set_range", t("rangeApply"), modeDraft === "auto" && readout ? { mode: modeDraft, adaptive: true } : { mode: modeDraft });
  }

  async function clearRfb() {
    const result = await send("set_range", t("rfbClear"), { clear_rfb: true });
    // The table measured here is gone on the device too.
    if (result) setRfbRows(null);
  }

  async function measureRfb() {
    const mv = fieldNumber(measureVref);
    const result = await send("rfb_measure", t("rfbMeasure"), mv !== null ? { vref_mv: mv } : {}, 95000);
    // USB power shifts the readings by a few mV: the table may be off on the battery.
    if (result) setUsbPowerWarning(result.usb_power === true || (Array.isArray(result.warnings) && result.warnings.includes("usb_power_connected")));
    if (result && Array.isArray(result.rows)) setRfbRows(result.rows as RfbRow[]);
  }

  async function runSweep() {
    const values = numbers({ start_mv: sweepStart, stop_mv: sweepStop, step_mv: sweepStep, settle_ms: sweepSettle });
    if (values === null) return;
    // The backend waits up to 120 s for a sweep (arduino_response.py); wait a little longer.
    const result = await send("vref_sweep", t("sweepTitle"), values, 130000);
    if (result && Array.isArray(result.steps)) {
      setSweep({
        rows: num(result.rows) ?? 0,
        cols: num(result.cols) ?? 0,
        steps: result.steps as SweepStep[],
        calibration: {
          rfb_ohm: Array.isArray(result.rfb_ohm) ? (result.rfb_ohm as unknown[]).map((v) => num(v) ?? 0) : undefined,
          offset_mv: Array.isArray(result.offset_mv) ? (result.offset_mv as unknown[]).map((v) => num(v) ?? 0) : undefined,
        },
        fallbackRfbOhm: (fieldNumber(sweepSolderedRfb) ?? 0) > 0 ? (fieldNumber(sweepSolderedRfb) ?? 0) : 0,
      });
    }
  }

  const summary: SweepSummary[] = sweep ? summarizeSweep(sweep.steps, sweep.rows, sweep.cols, sweep.calibration, sweep.fallbackRfbOhm || undefined) : [];
  const spread = rsSpreadFraction(summary);
  const rsProblem = sweep ? sweepRsProblem(summary, sweep.calibration, sweep.fallbackRfbOhm || undefined) : null;

  // The status cards: what the device is doing now.
  const measuredRfb = (rfbRows ? rfbRows.map((row) => row.rfb_ohm) : rfbTable).filter((value) => value > 0);
  const rfbRowCount = rfbRows ? rfbRows.length : rfbTable.length;
  const rfbMedian = measuredRfb.length ? [...measuredRfb].sort((a, b) => a - b)[Math.floor(measuredRfb.length / 2)] : null;
  const zone = vrefZone(currentMv, modeNow, strapVerifiedMv);
  // D13 checked free: green up to the verified ceiling instead of 700 / 800 mV.
  const marginMv = strapVerifiedMv !== null ? Math.max(STRAP_MARGIN_MV, strapVerifiedMv) : STRAP_MARGIN_MV;
  const riskMv = strapVerifiedMv !== null ? Math.max(STRAP_RISK_MV, strapVerifiedMv) : STRAP_RISK_MV;
  // The slider runs from 100 mV to the ceiling; the bar under it marks where
  // a reset that skips the shutdown handler starts to risk the GPIO45 strap.
  // With D13 free the slider reaches 2000 mV (a load on D13: its ceiling).
  const sliderMax = strapOpen
    ? Math.max(SAFE_VREF_MV + 10, strapState === "loaded" && strapCeilingMv !== null ? strapCeilingMv : VREF_MAX_MV)
    : Math.max(SAFE_VREF_MV + 10, limitMv ?? DEFAULT_LIMIT_MV);
  const draftMv = fieldNumber(vrefDraft) ?? SAFE_VREF_MV;
  const span = sliderMax - MIN_VREF_MV;
  const share = (from: number, to: number) => Math.max(0, Math.min(to, sliderMax) - Math.max(from, MIN_VREF_MV)) / span;
  const autoSteps = num(range.auto_steps);
  // Rows without a measured Rfb read 0 in conductance: fine where none is soldered.
  const unmeasuredRows = rfbRowCount > 0 ? rfbRowCount - measuredRfb.length : 0;

  // Reading corrections: one form, one Apply (set_range for the range's own
  // switches, set_readout for the adaptive readout on its own).
  const showHdr = modeNow === "auto" && autoPolicy !== null;
  const showAdaptive = readout !== null && modeNow === "conductance" && (devMode || adaptiveNow);
  const seriesValue = fieldNumber(seriesDraft);
  const seriesInvalid = seriesNow !== null && (seriesValue === null || seriesValue < 0 || seriesValue > SERIES_MAX_OHM);
  const seriesDirty = seriesNow !== null && !seriesInvalid && seriesValue !== seriesNow;
  const hdrDirty = showHdr && (hdrDraft !== hdrNow || ruleNow !== "v2");
  const leakDirty = leakDraft !== leakNow;
  const adaptiveDirty = showAdaptive && adaptiveDraft !== adaptiveNow;
  const correctionsDirty = leakDirty || seriesDirty || hdrDirty || adaptiveDirty;

  async function applyCorrections() {
    const payload: Record<string, unknown> = {};
    if (leakDirty) payload.leak_comp = leakDraft;
    if (seriesDirty && seriesValue !== null) payload.col_series_ohm = seriesValue;
    if (hdrDirty) payload.auto_policy = { rule: "v2", hdr: hdrDraft };
    if (Object.keys(payload).length > 0 && !(await send("set_range", t("rangeApply"), payload))) return;
    if (adaptiveDirty) await send("set_readout", t("rangeApply"), { adaptive: adaptiveDraft });
  }

  function revertCorrections() {
    setLeakDraft(leakNow);
    setHdrDraft(hdrNow);
    setAdaptiveDraft(adaptiveNow);
    setSeriesDraft(seriesNow !== null ? String(seriesNow) : "");
  }

  const readoutLine = readout
    ? tv("readoutStatus", {
      period: ((num(readout.frame_period_us) ?? 0) / 1000).toFixed(1),
      max: ((num(readout.frame_period_max_us) ?? 0) / 1000).toFixed(1),
      floor: num(readout.fps_floor) ?? 45,
      misses: num(readout.floor_misses) ?? 0,
      slots: num(readout.tracker_slots) ?? 0,
      skips: num(readout.tracker_skips) ?? 0,
      invalid: num(readout.invalid_cells) ?? 0,
      over: num(readout.over_cells) ?? 0,
    })
    : null;
  const strapNotice = strapState
    ? (
      <p className={strapState === "loaded" || strapState === "unverified" ? "notice" : "field-hint"}>
        {tv(`vrefStrapStatus_${strapState}`, { ceil: strapCeilingMv ?? "-", load: strapLoadNs !== null ? (strapLoadNs / 1000).toFixed(1) : "-" })}
      </p>
    )
    : null;

  return (
    <>
      {usbPowerWarning ? <p className="notice">{t("rfbUsbPowerWarning")}</p> : null}
      {error ? <p className="notice error">{error}</p> : null}

      <div className="metric-row vref-status">
        <div className="metric">
          <div className="metric-label">{t("rangeMode")}</div>
          <div className="metric-value">{t(`rangeModeShort_${modeNow}`)}</div>
          <div className="field-hint">{modeNow === "raw" ? "mV" : "µS"}</div>
        </div>
        <div className={`metric vref-zone-${zone}`}>
          <div className="metric-label">{t("vrefMv")}</div>
          <div className="metric-value">{currentMv !== null ? `${currentMv} mV` : "-"}</div>
          <div className="field-hint">{t(`vrefZone_${zone}`)}</div>
        </div>
        <div className="metric">
          <div className="metric-label">{t("vrefCalibrationMetric")}</div>
          <div className="metric-value">{calibrated ? `${measuredRfb.length}/${rfbRowCount}` : "-"}</div>
          <div className="field-hint">{calibrated ? t("rfbRowsMeasured") : t("rfbNotMeasured")}</div>
        </div>
      </div>

      {/* 1. How the device reads: the one choice most people make here. */}
      <div className="settings-subsection">
        <h4>{t("vrefReadingTitle")}</h4>
        <div className="field-grid">
          <div className="field">
            <ChoiceSegment<RangeModeName>
              label={t("rangeMode")}
              value={modeDraft}
              disabled={working}
              options={RANGE_MODES.map((mode) => ({ value: mode, label: t(`rangeModeShort_${mode}`), disabled: mode !== "raw" && !calibrated }))}
              onChange={setModeDraft}
              classic={
                <Select value={modeDraft} disabled={working} aria-label={t("rangeMode")} onChange={(event) => setModeDraft(event.target.value as RangeModeName)}>
                  {RANGE_MODES.map((mode) => (
                    <option key={mode} value={mode} disabled={mode !== "raw" && !calibrated}>{t(`rangeModeShort_${mode}`)}</option>
                  ))}
                </Select>
              }
            />
          </div>
          <div className="field settings-field-action">
            <button
              className="button primary"
              type="button"
              disabled={working || modeDraft === modeNow || (modeDraft !== "raw" && !calibrated)}
              onClick={() => void applyMode()}
            >
              {busy === "set_range" ? t("running") : t("rangeApply")}
            </button>
          </div>
        </div>
        <p className="field-hint">{t(`rangeModeSummary_${modeDraft}`)}</p>
        <details className="field-hint vref-mode-detail">
          <summary>{t("rangeModeDetails")}</summary>
          <p>
            {modeDraft === "raw"
              ? t("rangeModeRawHint")
              : modeDraft === "conductance"
                ? t("rangeModeConductanceHint")
                : t("rangeModeAutoHint").replace("{ceil}", String(autoCeilingMv ?? DEFAULT_LIMIT_MV))}
          </p>
          {modeDraft !== "raw" ? <p>{t("rangeConductanceCalibrationHint")}</p> : null}
        </details>
        {!calibrated || calOutdated ? (
          <div className="notice vref-needs-rfb">
            <span>{t(calibrated ? "rangeCalOutdated" : "rangeNeedsRfb")}</span>
            <button className="button" type="button" disabled={working} onClick={() => void measureRfb()}>{busy === "rfb_measure" ? t("running") : t("rfbMeasure")}</button>
          </div>
        ) : null}
        {modeNow !== "raw" && rfbValid && unmeasuredRows > 0 ? (
          <p className="field-hint">{t("rfbUnmeasuredRowsHint").replace("{n}", String(unmeasuredRows))}</p>
        ) : null}
      </div>

      {/* 2. Vref: chosen by the device in auto range, set by hand otherwise. */}
      <div className="settings-subsection">
        <h4>{t("vrefControlTitle")}</h4>
        {modeNow === "auto" ? (
          <>
            <p className="field-hint">{tv("vrefAutoLine", { mv: currentMv ?? "-", ceil: autoCeilingMv ?? "-" })}</p>
            {autoCeilingBy === "table" && strapCeilingMv !== null && calTableTopMv !== null && strapCeilingMv > calTableTopMv ? (
              <div className="notice vref-needs-rfb">
                <span>{tv("vrefAutoTableShort", { top: calTableTopMv, strap: strapCeilingMv })}</span>
                <button className="button" type="button" disabled={working} onClick={() => void measureRfb()}>{busy === "rfb_measure" ? t("running") : t("rfbMeasure")}</button>
              </div>
            ) : null}
            {autoCeilingBy === "strap" && strapState && strapState !== "clear" ? strapNotice : null}
          </>
        ) : (
          <>
            <div className="vref-slider">
              <input
                type="range"
                min={MIN_VREF_MV}
                max={sliderMax}
                step="10"
                value={Math.min(Math.max(draftMv, MIN_VREF_MV), sliderMax)}
                disabled={working}
                aria-label={t("vrefInputLabel")}
                onChange={(event) => setVrefDraft(event.target.value)}
              />
              <input type="number" min={MIN_VREF_MV} max={sliderMax} step="10" value={vrefDraft} aria-label={t("vrefInputLabel")} onChange={(event) => setVrefDraft(event.target.value)} />
              <span>mV</span>
            </div>
            <div className="vref-zone-bar" aria-hidden="true">
              <span className="safe" style={{ flexGrow: share(MIN_VREF_MV, marginMv) }} />
              <span className="near" style={{ flexGrow: share(marginMv, riskMv) }} />
              <span className="risk" style={{ flexGrow: share(riskMv, sliderMax) }} />
            </div>
            <p className="field-hint">{t(strapVerifiedMv !== null && strapVerifiedMv > STRAP_MARGIN_MV ? "vrefZoneLegendVerified" : "vrefZoneLegend")}</p>
            {strapOpen && draftMv > (limitMv ?? DEFAULT_LIMIT_MV) ? <p className="field-hint">{t("vrefAboveLimitApplyHint")}</p> : null}
            <div className="actions compact">
              <button className="button primary" type="button" disabled={working} onClick={() => void applyVref()}>{busy === "set_vref" ? t("running") : t("vrefApply")}</button>
              <button className="button" type="button" disabled={working || currentMv === SAFE_VREF_MV} onClick={() => void send("set_vref", t("vrefReset"), { mv: SAFE_VREF_MV })}>{t("vrefReset")}</button>
            </div>
          </>
        )}
      </div>

      <details className="settings-more">
        <summary>{t("vrefToolsTitle")}</summary>
        <div className="settings-more-body">
          {/* Corrections: every switch is a draft, one Apply sends them. */}
          <div className="settings-subsection">
            <h4>{t("readingCorrectionTitle")}</h4>
            <div className="field-grid">
              <div className="field">
                <label>{t("rangeLeak")}</label>
                <Toggle checked={leakDraft} disabled={working} label={t("rangeLeak")} onChange={setLeakDraft} />
              </div>
              {seriesNow !== null ? (
                <div className="field">
                  <label>{t("colSeriesOhm")}</label>
                  <div className="input-with-unit">
                    <input type="number" min="0" max={SERIES_MAX_OHM} step="1" value={seriesDraft} disabled={working} aria-label={t("colSeriesOhm")} onChange={(event) => setSeriesDraft(event.target.value)} />
                    <span>Ω</span>
                    <button className="button" type="button" disabled={working || seriesValue === SERIES_DEFAULT_OHM} onClick={() => setSeriesDraft(String(SERIES_DEFAULT_OHM))}>{tv("colSeriesDefault", { ohm: SERIES_DEFAULT_OHM })}</button>
                  </div>
                </div>
              ) : null}
              {showHdr ? (
                <div className="field">
                  <label>{t("autoPolicyHdr")}</label>
                  <Toggle checked={hdrDraft} disabled={working} label={t("autoPolicyHdr")} onChange={setHdrDraft} />
                </div>
              ) : null}
              {showAdaptive ? (
                <div className="field">
                  <label>{t("readoutAdaptive")}</label>
                  <Toggle checked={adaptiveDraft} disabled={working || !calibrated} label={t("readoutAdaptive")} onChange={setAdaptiveDraft} />
                </div>
              ) : null}
            </div>
            {seriesInvalid ? <p className="notice error">{tv("colSeriesInvalid", { max: SERIES_MAX_OHM })}</p> : null}
            <ul className="field-hint vref-correction-hints">
              <li>{t("rangeLeakHint")}</li>
              {seriesNow !== null ? <li>{t("colSeriesOhmHint")}</li> : null}
              {showHdr ? <li>{t("autoPolicyHint")}</li> : null}
              {showAdaptive ? <li>{t("readoutAdaptiveHint")}</li> : null}
            </ul>
            <div className="actions compact">
              <button className="button" type="button" disabled={working || !correctionsDirty} onClick={revertCorrections}>{t("cancel")}</button>
              <button className="button primary" type="button" disabled={working || !correctionsDirty || seriesInvalid} onClick={() => void applyCorrections()}>
                {busy === "set_range" || busy === "set_readout" ? t("running") : t("rangeApply")}
              </button>
            </div>
          </div>

          <div className="settings-subsection">
            <h4>{t("rfbTitle")}</h4>
            <p className="service-muted">{t("rfbCopy")}</p>
            <div className="field-grid">
              <div className="field">
                <label>{t("rfbMeasureVref")}</label>
                <input type="number" min={MIN_VREF_MV} step="10" value={measureVref} placeholder={String(currentMv ?? SAFE_VREF_MV)} onChange={(event) => setMeasureVref(event.target.value)} />
              </div>
            </div>
            <div className="actions compact">
              <button className="button" type="button" disabled={working} onClick={() => void measureRfb()}>{busy === "rfb_measure" ? t("running") : t("rfbMeasure")}</button>
              <button className="button" type="button" disabled={working || !rfbValid} onClick={() => void clearRfb()}>{t("rfbClear")}</button>
            </div>
            <RfbBoardMap board={board} ds={tv} />
            {rfbValid || rfbRows ? (
              <details className="settings-more">
                <summary>{t("rfbTableShow")}</summary>
                <table className="data-table">
                  <thead><tr><th>{t("rfbRow")}</th><th>{t("rfbValue")}</th><th>{t("rfbOffset")}</th><th>{t("rfbStatus")}</th></tr></thead>
                  <tbody>
                    {rfbDisplay.map((item) => (
                      <tr key={item.row}>
                        <td title={`${t("rfbRowIndex")} ${item.row}`}>{rfbRowPin(pinList.length ? pinList : null, item.row)}</td>
                        <td>{kOhm(item.rfb_ohm)}</td>
                        <td>{item.offset_mv !== undefined && item.rfb_ohm > 0 ? `${item.offset_mv > 0 ? "+" : ""}${item.offset_mv.toFixed(1)} mV` : "-"}</td>
                        <td>
                          {item.status && item.status !== "unknown" ? t(`rfbStatus_${item.status}`) : t("rfbNotMeasured")}
                          {item.c_extrapolated_from_mv ? <span className="field-hint"> · {tv("rfbExtrapolatedFrom", { mv: item.c_extrapolated_from_mv })}</span> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            ) : null}
          </div>

          <div className="settings-subsection">
            <h4>{t("vrefLimitMv")}</h4>
            <p className="service-muted">{t("vrefLimitWarn")}</p>
            {strapNotice}
            <div className="field-grid">
              <div className="field">
                <label>{t("vrefLimitInputLabel")}</label>
                <input type="number" min={SAFE_VREF_MV} max="2000" step="10" value={limitDraft} onChange={(event) => setLimitDraft(event.target.value)} />
              </div>
              <div className="field settings-field-action">
                <button className="button" type="button" disabled={working} onClick={() => void sendNumbers("set_vref", t("vrefLimitApply"), { limit_mv: limitDraft })}>{t("vrefLimitApply")}</button>
              </div>
            </div>
            <p className="field-hint">{t("vrefEepromMv")}: {eepromMv !== null ? `${eepromMv} mV` : "-"}{vref.eeprom_ok === false ? " ⚠" : ""}</p>
          </div>

          <details className="settings-more">
            <summary>{t("vrefDiagnosticsTitle")}</summary>
            <div className="settings-more-body">
              <div className="settings-subsection">
                <h4>{t("vrefDiagnosticsStatus")}</h4>
                <p className="field-hint">
                  {t("rangeSaturatedShort")}: {saturatedRows ?? "-"}
                  {modeNow === "auto" ? ` · ${tv("vrefSmartStatus", { mv: currentMv ?? "-", ceil: autoCeilingMv ?? "-", steps: autoSteps ?? 0 })}` : ""}
                </p>
                {readoutLine && adaptiveNow ? <p className="field-hint">{readoutLine}</p> : null}
                {modeNow === "auto" && autoPolicy && ruleNow === "v2" ? (
                  <p className="field-hint">
                    {tv("autoPolicyStatus", {
                      clip: num(range.auto_clip_drops) ?? 0,
                      early: num(range.auto_early_drops) ?? 0,
                      raise: num(range.auto_raises) ?? 0,
                      hdr: num(range.hdr_frames) ?? 0,
                      us: num(range.hdr_last_us) ?? 0,
                      out: num(range.out_of_range_cells) ?? 0,
                    })}
                  </p>
                ) : null}
              </div>

              <div className="settings-subsection">
                <h4>{t("vrefCalibrationSwitch")}</h4>
                <p className="field-hint">{calibrationOn ? t("calSwitchStateOn") : t("calSwitchStateOff")}</p>
                <div className="actions compact">
                  <button className="button" type="button" disabled={working || vref.calibration_available === false} onClick={() => void send("calibration_switch", t("vrefCalibrationSwitch"), { on: !calibrationOn })}>
                    {calibrationOn ? t("calSwitchTurnOff") : t("calSwitchTurnOn")}
                  </button>
                </div>
              </div>

              <div className="settings-subsection">
                <h4>{t("sweepTitle")}</h4>
                <p className="service-muted">{t("sweepCopy")}</p>
                {!rfbValid ? <p className="notice">{t("sweepNeedsRfb")}</p> : null}
                <div className="field-grid">
                  <div className="field"><label>{t("sweepStart")}</label><input type="number" min={MIN_VREF_MV} step="10" value={sweepStart} onChange={(event) => setSweepStart(event.target.value)} /></div>
                  <div className="field"><label>{t("sweepStop")}</label><input type="number" min={MIN_VREF_MV} step="10" value={sweepStop} onChange={(event) => setSweepStop(event.target.value)} /></div>
                  <div className="field"><label>{t("sweepStep")}</label><input type="number" min="10" step="10" value={sweepStep} onChange={(event) => setSweepStep(event.target.value)} /></div>
                  <div className="field"><label>{t("sweepSettle")}</label><input type="number" min="20" max="1000" step="10" value={sweepSettle} onChange={(event) => setSweepSettle(event.target.value)} /></div>
                  <div className="field"><label>{t("sweepSolderedRfb")}</label><input type="number" min="0" step="100" value={sweepSolderedRfb} onChange={(event) => setSweepSolderedRfb(event.target.value)} /></div>
                </div>
                <div className="actions compact">
                  <button className="button" type="button" disabled={working} onClick={() => void runSweep()}>{busy === "vref_sweep" ? t("sweepRunning") : t("sweepRun")}</button>
                  {sweep ? <button className="button" type="button" onClick={() => download(`vref-sweep-${Date.now()}.csv`, sweepCsv(sweep.steps, sweep.rows, sweep.cols, sweep.calibration))}>{t("sweepDownload")}</button> : null}
                </div>
                {sweep ? (
                  <>
                    <table className="data-table">
                      <thead><tr><th>Vref</th><th>{t("sweepRfbMean")}</th><th>{t("sweepRsMedian")}</th><th>{t("sweepUsedCells")}</th><th>{t("sweepSaturatedCells")}</th></tr></thead>
                      <tbody>
                        {summary.map((item) => (
                          <tr key={item.vrefMv}>
                            <td>{item.vrefMv} mV</td>
                            <td>{kOhm(item.rfbMeanOhm)}</td>
                            <td>{kOhm(item.rsMedianOhm)}</td>
                            <td>{item.usedCells}</td>
                            <td>{item.saturatedCells}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {spread !== null ? <p className="service-muted">{t("sweepSpread")}: {(spread * 100).toFixed(1)}%</p> : <p className="service-muted">{t(rsProblem === "no_rfb" ? "sweepNoRs" : "sweepFewSteps")}</p>}
                  </>
                ) : null}
              </div>
            </div>
          </details>
        </div>
      </details>
    </>
  );
}
