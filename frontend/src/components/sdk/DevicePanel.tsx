import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Check, Circle, Loader2, Play, Square, Trash2 } from "lucide-react";

import { CapabilityConsent } from "../CapabilityConsent";
import { useI18n } from "../../i18n";
import { dangerousCapabilities } from "../../lib/appGrant";
import type { NormalizedDevice } from "../../lib/device";
import { commandFailure, pollDeviceCommand, useDeviceCommand } from "../../lib/deviceCommand";
import {
  type AppOutputValue,
  type InstalledApp,
  appErrorKey,
  appEventView,
  appListEventSeq,
  formatCpu,
  parseAppEventEntry,
  parseAppEvents,
  parseAppList,
  parseAppOutputs,
} from "../../lib/deviceApps";
import { bytesToHex, installAppPackage, type TransferProgress } from "../../lib/deviceFileTransfer";
import { AppEventLog, addIdeRun, faultLocation, ideMinFirmware, ideTargetBlocker, loadIdeRuns, removeIdeRun, type IdeBlocker } from "../../lib/ideDevice";
import { sha256Hex, type SdkProject } from "../../lib/sdkProject";
import { useAdaptivePoll, useAppViewPoll } from "../../lib/useAppViewPoll";
import {
  addVisualizationListener,
  isVisualizationSubscribed,
  subscribeVisualization,
  unsubscribeVisualization,
} from "../../lib/wsClient";
import { CAPABILITIES, compileSource, type Analysis, type AppSymbol, type LineMapEntry } from "../../sdk/lib/index.mjs";
import { LedDot, OledPanel, StripPixels } from "./IndicatorViews";

// NH IDE's Device tab: the current build, installed and run on a real device
// over its normal connection (the same commands as the App Store's install),
// with the app's events, variables and outputs read back from it. Only a
// device whose owner turned on its Developer option can be picked.
//
// The app stays installed and active on the device until it is stopped, so a
// run is remembered in this browser (ideDevice IdeRun): the tab takes it back
// up when it shows this app again and the device says it still runs, and the
// browser asks before the page is closed while one is going.

type Step = "maintenance" | "upload" | "install" | "activate" | "restore";
type Stage = "idle" | "installing" | "running" | "stopping";

type Session = {
  uid: string;
  deviceName: string;
  appId: string;
  /** what the runtime calls the app (its id from v2.1.0 on) */
  appName: string;
  /** the line map of the build that was installed */
  lines: LineMapEntry[];
  /** the source that was installed, to tell when the editor has moved on */
  source: string;
  symbols: AppSymbol[];
  active: boolean;
};

const TARGET_KEY = "nhos-ide-device-target";
const CONSOLE_PAINT_MS = 250;

function loadTarget(): string {
  try {
    return window.localStorage.getItem(TARGET_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveTarget(uid: string) {
  try {
    window.localStorage.setItem(TARGET_KEY, uid);
  } catch {
    // Not remembered; nothing else depends on it.
  }
}

function isMaintenance(mode: string | undefined): boolean {
  return mode === "maintenance" || mode === "safe_maintenance";
}

function sameDevice(dn: unknown, uid: string): boolean {
  const clean = (value: string) => value.replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  return clean(String(dn ?? "")) === clean(uid);
}

function formatValue(item: AppOutputValue): string {
  if (item.type === "boolean") return item.bool || item.value !== 0 ? "true" : "false";
  return Number.isInteger(item.value) ? String(item.value) : item.value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

export function DevicePanel({
  project,
  analysis,
  analysisCurrent,
  devices,
  cellCount,
  onRevealLine,
  onMarkLines,
}: {
  project: SdkProject;
  analysis: Analysis;
  /** The analysis is of the editor's text as it is now (it trails typing a little). */
  analysisCurrent: boolean;
  devices: NormalizedDevice[];
  cellCount: number;
  onRevealLine: (line: number) => void;
  /** Lines to mark in the editor (where the app faulted). */
  onMarkLines: (lines: Set<number>) => void;
}) {
  const { t } = useI18n();
  const [targetUid, setTargetUid] = useState(loadTarget);
  const [stage, setStage] = useState<Stage>("idle");
  const [step, setStep] = useState<Step | null>(null);
  const [skipMaintenance, setSkipMaintenance] = useState(false);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [variables, setVariables] = useState<AppOutputValue[]>([]);
  const [runtime, setRuntime] = useState<InstalledApp | null>(null);
  const [, setPainted] = useState(0);
  const logRef = useRef<AppEventLog | null>(null);
  const dirtyRef = useRef(false);
  const abortRef = useRef({ current: false });

  const isFlow = project.kind === "flow";
  const manifest = (analysis.package?.manifest ?? {}) as { id?: string; min_os?: string; capabilities?: string[] };
  const minOs = manifest.min_os ?? analysis.report?.minOs ?? "";
  const minFirmware = ideMinFirmware(minOs);
  const dangerous = useMemo(() => dangerousCapabilities(manifest.capabilities), [manifest.capabilities]);
  const dangerousKey = dangerous.join(",");
  useEffect(() => { setAgreed(false); }, [dangerousKey]);

  const candidates = useMemo(() => devices
    .map((device) => ({ device, blocker: ideTargetBlocker(device, minOs) as IdeBlocker }))
    .sort((a, b) => Number(Boolean(a.blocker)) - Number(Boolean(b.blocker)) || a.device.displayName.localeCompare(b.device.displayName)),
  [devices, minOs]);
  const selected = candidates.find((item) => item.device.uid === targetUid && !item.blocker) ?? null;
  const sessionUid = session?.active ? session.uid : "";
  const { queue } = useDeviceCommand(session?.active ? session.uid : selected?.device.uid ?? "");

  const pick = (uid: string) => {
    setTargetUid(uid);
    saveTarget(uid);
  };

  const describeError = useCallback((raw: string) => {
    const key = appErrorKey(raw);
    return key ? t(key) : raw;
  }, [t]);

  // --- running it ---
  const run = async () => {
    if (!selected || !analysisCurrent || !analysis.ok || !analysis.bytes || !analysis.package || !manifest.id) return;
    const device = selected.device;
    const appId = manifest.id;
    const bytes = analysis.bytes;
    const source = project.source;
    // The package bytes are the same; compiling again is only for its line map.
    const { debug } = compileSource(source, { cellCount });
    const symbols = (analysis.package.symbols ?? []) as AppSymbol[];
    const already = isMaintenance(device.mode);
    setSkipMaintenance(already);
    setStage("installing");
    setError("");
    setNotice("");
    setProgress(null);
    setVariables([]);
    setRuntime(null);
    abortRef.current.current = false;
    let entered = false;
    try {
      const sha256 = await sha256Hex(bytes);
      // Events from before this run are not this run's.
      const before = await queue({ command: "app_list" });
      const baseline = appListEventSeq(before.result) ?? 0;
      if (!already) {
        setStep("maintenance");
        const entering = await queue({ command: "enter_maintenance", reason: "app_debug" });
        const failure = commandFailure(entering.result);
        if (failure) throw new Error(failure);
        entered = true;
      }
      await installAppPackage(queue, {
        appId,
        devicePath: `apps/${appId}.nha`,
        dataHex: bytesToHex(bytes),
        sha256,
        // A running app replaced in place is reloaded with the new package.
        replace: true,
        grant: dangerous,
        onPhase: (phase) => {
          if (phase === "upload" || phase === "install") setStep(phase);
        },
        onProgress: setProgress,
        abortRef: abortRef.current,
      });
      setStep("activate");
      const activated = await queue({ command: "app_activate", id: appId });
      const activateFailure = commandFailure(activated.result);
      if (activateFailure && activateFailure !== "already_active") throw new Error(activateFailure);
      if (entered) {
        setStep("restore");
        entered = false;
        await queue({ command: "exit_maintenance" });
      }
      const listed = await queue({ command: "app_list" });
      const found = parseAppList(listed.result).find((app) => app.name === appId || app.packageId === appId);
      const appName = found?.name || appId;
      logRef.current = new AppEventLog(appName, baseline);
      dirtyRef.current = true;
      setRuntime(found ?? null);
      setSession({ uid: device.uid, deviceName: device.displayName, appId, appName, lines: debug.lines, source, symbols, active: true });
      addIdeRun({ uid: device.uid, appId, deviceName: device.displayName });
      setStep(null);
      setStage("running");
    } catch (caught) {
      setError(describeError(caught instanceof Error ? caught.message : String(caught)));
      if (entered) {
        setStep("restore");
        await queue({ command: "exit_maintenance" }).catch(() => undefined);
      }
      setStep(null);
      setStage(session?.active ? "running" : "idle");
    }
  };

  const stop = async () => {
    if (!session?.active) return;
    const device = devices.find((item) => item.uid === session.uid);
    setStage("stopping");
    setError("");
    let entered = false;
    try {
      if (!isMaintenance(device?.mode)) {
        const entering = await queue({ command: "enter_maintenance", reason: "app_debug" });
        const failure = commandFailure(entering.result);
        if (failure) throw new Error(failure);
        entered = true;
      }
      const result = await queue({ command: "app_deactivate", id: session.appId });
      const failure = commandFailure(result.result);
      if (failure && failure !== "app_not_active") throw new Error(failure);
      setSession({ ...session, active: false });
      removeIdeRun(session.uid, session.appId);
      setNotice(t("ideStopped"));
      setStage("idle");
    } catch (caught) {
      setError(`${t("ideStopFailed")}: ${describeError(caught instanceof Error ? caught.message : String(caught))}`);
      setStage("running");
    } finally {
      if (entered) await queue({ command: "exit_maintenance" }).catch(() => undefined);
    }
  };

  /** Stop, then take the package off the device: nothing of this run is left there. */
  const uninstall = async () => {
    if (!session) return;
    const device = devices.find((item) => item.uid === session.uid);
    setStage("stopping");
    setError("");
    let entered = false;
    try {
      if (!isMaintenance(device?.mode)) {
        const entering = await queue({ command: "enter_maintenance", reason: "app_debug" });
        const failure = commandFailure(entering.result);
        if (failure) throw new Error(failure);
        entered = true;
      }
      const stopped = commandFailure((await queue({ command: "app_deactivate", id: session.appId })).result);
      if (stopped && stopped !== "app_not_active") throw new Error(stopped);
      const removed = commandFailure((await queue({ command: "app_uninstall", id: session.appId })).result);
      if (removed && !removed.startsWith("unknown_package")) throw new Error(removed);
      removeIdeRun(session.uid, session.appId);
      setSession(null);
      setNotice(t("ideUninstalled"));
      setStage("idle");
    } catch (caught) {
      setError(`${t("ideStopFailed")}: ${describeError(caught instanceof Error ? caught.message : String(caught))}`);
      setStage(session.active ? "running" : "idle");
    } finally {
      if (entered) await queue({ command: "exit_maintenance" }).catch(() => undefined);
    }
  };

  // --- a run left going: taken back up when this app shows again ---
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const appIdNow = manifest.id ?? "";
  useEffect(() => {
    if (!isFlow || !appIdNow) return undefined;
    const run = loadIdeRuns().find((item) => item.appId === appIdNow);
    if (!run || sessionRef.current) return undefined;
    let alive = true;
    void (async () => {
      const listed = await pollDeviceCommand(run.uid, { command: "app_list" }).catch(() => null);
      if (!alive || sessionRef.current) return;
      if (!listed?.result || commandFailure(listed.result)) return; // offline or busy: ask again next time
      const found = parseAppList(listed.result).find((app) => app.name === appIdNow || app.packageId === appIdNow);
      if (!found) {
        removeIdeRun(run.uid, appIdNow);
        return;
      }
      let lines: LineMapEntry[] = [];
      try {
        lines = compileSource(project.source, { cellCount }).debug.lines;
      } catch {
        // The source no longer compiles: still the run, without a line map.
      }
      const appName = found.name || appIdNow;
      logRef.current = new AppEventLog(appName, appListEventSeq(listed.result) ?? 0);
      dirtyRef.current = true;
      setRuntime(found);
      setSession({ uid: run.uid, deviceName: run.deviceName, appId: appIdNow, appName, lines, source: project.source, symbols: (analysis.package?.symbols ?? []) as AppSymbol[], active: true });
      setStage("running");
    })();
    return () => {
      alive = false;
    };
    // Once per app shown; the source is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isFlow, appIdNow]);

  // Closing or reloading the page while a run is going: the browser asks first.
  const runningNow = Boolean(session?.active);
  useEffect(() => {
    if (!runningNow) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [runningNow]);

  // --- reading it back ---
  const live = stage === "running" && Boolean(session?.active);
  const busyRef = useRef(false);
  busyRef.current = stage !== "running";

  // The stream carries every app's events on the frames they happened on;
  // frames the backend coalesced away are found as seq gaps and paged in.
  useEffect(() => {
    if (!live || !sessionUid) return undefined;
    const wasSubscribed = isVisualizationSubscribed(sessionUid);
    subscribeVisualization(sessionUid);
    const off = addVisualizationListener((item) => {
      if (!sameDevice(item.dn, sessionUid)) return;
      const raw = (item as { app_events?: unknown }).app_events;
      if (!Array.isArray(raw) || !raw.length || !logRef.current) return;
      if (logRef.current.add(raw.map(parseAppEventEntry))) dirtyRef.current = true;
    });
    const timer = window.setInterval(() => {
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      setPainted((value) => value + 1);
    }, CONSOLE_PAINT_MS);
    return () => {
      off();
      window.clearInterval(timer);
      if (!wasSubscribed) unsubscribeVisualization(sessionUid);
    };
  }, [live, sessionUid]);

  // Variables (app_list with this app's outputs) about once a second; the same
  // reply's event_seq says whether the console has missed anything.
  const appName = session?.appName ?? "";
  const symbols = session?.symbols;
  useAdaptivePoll(live, async () => {
    if (!sessionUid || !appName) return false;
    const listed = await pollDeviceCommand(sessionUid, { command: "app_list", outputs: appName });
    if (!listed.result || commandFailure(listed.result)) return false;
    setVariables(parseAppOutputs(listed.result, appName, symbols ?? []));
    setRuntime(parseAppList(listed.result).find((app) => app.name === appName) ?? null);
    const log = logRef.current;
    const since = log?.missingSince(appListEventSeq(listed.result));
    if (log && since !== null && since !== undefined) {
      const page = await pollDeviceCommand(sessionUid, { command: "app_events", since_seq: since });
      if (page.result && !commandFailure(page.result)) {
        log.addPage(parseAppEvents(page.result));
        dirtyRef.current = true;
      }
    }
    return true;
  }, () => busyRef.current);

  const viewPoll = useCallback(
    (payload: Record<string, unknown>, timeoutMs?: number) => pollDeviceCommand(sessionUid, payload, timeoutMs),
    [sessionUid],
  );
  const { view, unsupported: viewUnsupported } = useAppViewPoll({ enabled: live, poll: viewPoll, paused: () => busyRef.current });

  // --- what it shows ---
  const log = logRef.current;
  const events = log?.entries ?? [];
  const sourceChanged = Boolean(session && session.source !== project.source);
  const faultLines = useMemo(() => {
    const lines = new Set<number>();
    if (!session || sourceChanged) return lines;
    for (const event of events) {
      if (event.event !== "fault") continue;
      const at = faultLocation(session.lines, event.value);
      if (at.line) lines.add(at.line);
    }
    if (runtime?.faultPc !== null && runtime?.faultPc !== undefined) {
      const at = faultLocation(session.lines, runtime.faultPc);
      if (at.line) lines.add(at.line);
    }
    return lines;
  }, [session, sourceChanged, events.length, runtime?.faultPc]); // eslint-disable-line react-hooks/exhaustive-deps
  const faultKey = [...faultLines].sort((a, b) => a - b).join(",");
  const onMarkLinesRef = useRef(onMarkLines);
  onMarkLinesRef.current = onMarkLines;
  useEffect(() => {
    onMarkLinesRef.current(new Set(faultKey ? faultKey.split(",").map(Number) : []));
  }, [faultKey]);
  useEffect(() => () => onMarkLinesRef.current(new Set()), []);

  const rows = (view?.oled.rows ?? []).map((row) => (row && row.app === appName ? row : null));
  const drawsOled = rows.some(Boolean);
  const ledRequest = view?.statusLed.request && view.statusLed.request.app === appName ? view.statusLed.request : null;
  const extCap = (CAPABILITIES as Record<string, number>).drive_ext_led ?? 0;
  const strip = runtime && extCap && (runtime.capabilities & extCap) !== 0 && view?.extLed.pixels && view.extLed.count > 0
    ? view.extLed.pixels
    : null;
  const load = view?.load?.apps.find((entry) => entry.name === appName) ?? runtime?.load ?? null;
  const runtimeFault = session && runtime?.faultPc !== null && runtime?.faultPc !== undefined
    ? faultLocation(session.lines, runtime.faultPc)
    : null;

  const reveal = (line: number | null) => {
    if (line) onRevealLine(line);
  };

  if (!isFlow) {
    return (
      <div className="sdk-panel ide-device">
        <p className="sdk-hint">{t("ideDeviceIntro")}</p>
        <p className="notice warning">{t("ideFlowOnly")}</p>
      </div>
    );
  }

  const percent = progress && progress.total ? Math.round((progress.loaded / progress.total) * 100) : 0;
  const steps: Step[] = skipMaintenance ? ["upload", "install", "activate"] : ["maintenance", "upload", "install", "activate", "restore"];
  const stepIndex = step ? steps.indexOf(step) : -1;
  const working = stage === "installing" || stage === "stopping";
  const canRun = Boolean(selected) && analysis.ok && analysisCurrent && !working && (dangerous.length === 0 || agreed);

  return (
    <div className="sdk-panel ide-device">
      <p className="sdk-hint">{t("ideDeviceIntro")}</p>

      <section className="ide-section" aria-label={t("ideDeviceTarget")}>
        <h3>{t("ideDeviceTarget")}</h3>
        {candidates.length ? (
          <ul className="ide-targets">
            {candidates.map(({ device, blocker }) => (
              <li key={device.uid} className={`ide-target${blocker ? " blocked" : ""}${selected?.device.uid === device.uid ? " selected" : ""}`}>
                <label>
                  <input
                    type="radio"
                    name="ide-device-target"
                    disabled={Boolean(blocker) || working || Boolean(session?.active)}
                    checked={selected?.device.uid === device.uid}
                    onChange={() => pick(device.uid)}
                  />
                  <span className="ide-target-name">{device.displayName}</span>
                  <span className="ide-target-meta">{device.firmwareVersion || "-"}</span>
                </label>
                {blocker ? (
                  <span className="ide-target-blocker">
                    {t(`ideBlocked_${blocker}`).replace("{version}", minFirmware)}
                    {blocker === "devMode" ? (
                      <> · <Link to={`/device/${encodeURIComponent(device.uid)}/settings?section=apps`}>{t("ideOpenDevSettings")}</Link></>
                    ) : null}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="sdk-hint">{t("ideDeviceNone")}</p>
        )}
      </section>

      {!analysis.ok ? <p className="notice warning">{t("ideFixErrors")}</p> : null}
      {analysis.ok && !selected && !session?.active ? <p className="sdk-hint">{t("idePickDevice")}</p> : null}
      {!session?.active ? <CapabilityConsent capabilities={dangerous} agreed={agreed} onAgree={setAgreed} /> : null}

      <div className="actions compact ide-actions">
        <button type="button" className="button primary compact" disabled={!canRun || (Boolean(session?.active) && session?.uid !== selected?.device.uid)} onClick={() => void run()}>
          <Play size={14} strokeWidth={2} />{session?.active ? t("ideRunAgain") : t("ideRun")}
        </button>
        {session?.active ? (
          <button type="button" className="button compact" disabled={working} onClick={() => void stop()}>
            <Square size={14} strokeWidth={2} />{t("ideStop")}
          </button>
        ) : null}
        {session && (session.active || selected?.device.uid === session.uid) ? (
          <button type="button" className="button ghost compact" disabled={working} onClick={() => void uninstall()}>
            <Trash2 size={14} strokeWidth={2} />{session.active ? t("ideStopUninstall") : t("ideUninstall")}
          </button>
        ) : null}
        {stage === "installing" ? (
          <button type="button" className="button ghost compact" onClick={() => { abortRef.current.current = true; }}>{t("cancel")}</button>
        ) : null}
      </div>

      {stage === "installing" ? (
        <ol className="app-install-steps ide-steps">
          {steps.map((item, index) => {
            const state = index < stepIndex ? "done" : index === stepIndex ? "active" : "pending";
            return (
              <li key={item} className={`app-install-step ${state}`}>
                {state === "done" ? <Check size={16} strokeWidth={2.4} aria-hidden="true" />
                  : state === "active" ? <Loader2 size={16} strokeWidth={2} className="app-install-spin" aria-hidden="true" />
                    : <Circle size={16} strokeWidth={2} aria-hidden="true" />}
                <span>{item === "activate" ? t("ideStep_activate") : t(`appInstallStep_${item}`)}</span>
                {item === "upload" && state === "active" ? <span className="app-install-percent">{percent}%</span> : null}
              </li>
            );
          })}
        </ol>
      ) : null}

      {error ? <p className="notice error">{stage === "stopping" || session?.active ? error : `${t("ideRunFailed")}: ${error}`}</p> : null}
      {notice && !error ? <p className="notice success">{notice}</p> : null}

      {session ? (
        <>
          {session.active ? (
            <p className="ide-running">
              <span className={`sdk-status-dot ${runtimeFault ? "fail" : "ok"}`} aria-hidden="true" />
              {t("ideRunningOn").replace("{device}", session.deviceName)}
              {runtime ? <span className="sdk-hint"> · {t("ideAppState")}: {runtime.state}</span> : null}
            </p>
          ) : null}
          {session.active ? <p className="sdk-hint">{t("ideStaysNote")}</p> : null}
          {sourceChanged ? <p className="sdk-hint">{t("ideSourceChanged")}</p> : null}
          {runtimeFault ? (
            <button type="button" className="sdk-diagnostic sdk-diagnostic-error ide-fault" disabled={!runtimeFault.line} title={t("ideRevealHint")} onClick={() => reveal(runtimeFault.line)}>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span className="sdk-diagnostic-message">{t("ideFaultAt").replace("{where}", runtimeFault.label)}</span>
            </button>
          ) : null}

          <section className="ide-section" aria-label={t("ideConsole")}>
            <header className="ide-section-header">
              <h3>{t("ideConsole")}</h3>
              <button type="button" className="button ghost compact" disabled={!events.length} onClick={() => { log?.clear(); setPainted((value) => value + 1); }}>
                <Trash2 size={13} strokeWidth={2} />{t("ideConsoleClear")}
              </button>
            </header>
            {log && log.lost > 0 ? <p className="sdk-hint">{t("ideEventsLost").replace("{count}", String(log.lost))}</p> : null}
            {events.length ? (
              <ol className="ide-console">
                {events.slice().reverse().map((event) => {
                  const shown = appEventView(event);
                  const fault = event.event === "fault" ? faultLocation(session.lines, event.value) : null;
                  return (
                    <li key={event.seq} className={`ide-event ide-event-${shown.name}`}>
                      <span className="ide-event-time sdk-mono">{(event.ms / 1000).toFixed(2)}</span>
                      <span className="ide-event-name">{shown.name}</span>
                      {fault ? (
                        <button type="button" className="ide-event-where sdk-mono" disabled={!fault.line} title={t("ideRevealHint")} onClick={() => reveal(fault.line)}>
                          {fault.label}
                        </button>
                      ) : null}
                      <span className="ide-event-detail">{shown.detail}</span>
                      {!fault && shown.value ? <span className="ide-event-value sdk-mono">{shown.value}</span> : null}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="sdk-hint">{t("ideConsoleEmpty")}</p>
            )}
          </section>

          <section className="ide-section" aria-label={t("ideVariables")}>
            <h3>{t("ideVariables")}</h3>
            {variables.length ? (
              <table className="ide-variables">
                <tbody>
                  {variables.map((item, index) => (
                    <tr key={`${item.name}-${index}`}>
                      <th scope="row" className="sdk-mono">{item.name}</th>
                      <td className="sdk-hint">{item.kind}</td>
                      <td className="sdk-mono">{formatValue(item)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="sdk-hint">{session.symbols.length ? "-" : t("ideVariablesEmpty")}</p>
            )}
          </section>

          <section className="ide-section" aria-label={t("ideOutput")}>
            <h3>{t("ideOutput")}</h3>
            {viewUnsupported ? <p className="sdk-hint">{t("appLiveUnsupported")}</p> : null}
            {drawsOled ? <OledPanel rows={rows} /> : null}
            {ledRequest ? <p className="ide-led"><LedDot rgb={ledRequest.rgb} /></p> : null}
            {strip ? <StripPixels pixels={strip} /> : null}
            {!viewUnsupported && view && !drawsOled && !ledRequest && !strip ? <p className="sdk-hint">{t("ideOutputNone")}</p> : null}
            {load ? <p className="sdk-hint">{t("ideLoad")}: {formatCpu(load.cpu10)}</p> : null}
          </section>
        </>
      ) : null}
    </div>
  );
}
