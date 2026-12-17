// NH IDE's Device tab: the pure parts (which device it may target, where a
// fault is in the source, and the event log with its gap tracking), kept out
// of the component so they can be tested on their own.

import { compareVersionCores } from "./versioning";
import type { AppEventEntry, AppEventPage } from "./deviceApps";
import { formatPc, sourcePosition, type LineMapEntry } from "../sdk/lib/index.mjs";

/** The app registry (app_install / app_activate) exists from firmware v1.1.0 on. */
export const IDE_REGISTRY_MIN_FIRMWARE = "v1.1.0";

/** The bits of a device the target picker looks at (a NormalizedDevice fits). */
export type IdeDeviceLike = {
  firmwareVersion: string;
  devMode: boolean;
  isControlUnavailable: boolean;
};

export type IdeBlocker = "" | "offline" | "firmware" | "devMode";

/** The lowest firmware a package can run on: its min_os, never below the registry's. */
export function ideMinFirmware(minOs: string | null | undefined): string {
  const stated = (minOs ?? "").trim();
  if (!stated) return IDE_REGISTRY_MIN_FIRMWARE;
  const normalized = stated.startsWith("v") ? stated : `v${stated}`;
  return compareVersionCores(normalized, IDE_REGISTRY_MIN_FIRMWARE) > 0 ? normalized : IDE_REGISTRY_MIN_FIRMWARE;
}

/**
 * Why the IDE may not run an app on `device`, or "" when it may. Developer
 * option off is a blocker of its own: the IDE never installs on a device
 * whose owner has not turned it on.
 */
export function ideTargetBlocker(device: IdeDeviceLike, minOs: string | null | undefined): IdeBlocker {
  if (device.isControlUnavailable) return "offline";
  if (!device.firmwareVersion || compareVersionCores(device.firmwareVersion, ideMinFirmware(minOs)) < 0) return "firmware";
  if (!device.devMode) return "devMode";
  return "";
}

export type FaultLocation = {
  /** "app.nhs:12:5", or "pc 123" when the line map does not cover it */
  label: string;
  /** 1-based source line, or null without a map entry */
  line: number | null;
};

/** Where in the source a fault's pc (a `fault` event's value / app_list fault_pc) is. */
export function faultLocation(
  lines: readonly LineMapEntry[] | null | undefined,
  pc: number | null | undefined,
  source = "app.nhs",
): FaultLocation {
  const at = sourcePosition(lines, pc);
  return { label: formatPc(source, lines, pc), line: at ? at.line : null };
}

/** At most this many of the app's events are kept for the console. */
export const IDE_MAX_EVENTS = 500;

/**
 * One app's events for the console, merged from the stream (latest-wins, so
 * frames -- and the events on them -- can be skipped) and from `app_events
 * {since_seq}` pages that fill the gaps.
 *
 * Event seqs are the device's, shared by every app, so gaps are found over
 * all events and only this app's are kept. `contiguous` is the highest seq up
 * to which every event has been seen; anything newer than it that the device
 * reports (a later event, app_list's event_seq) means a page is needed.
 */
export class AppEventLog {
  readonly app: string;
  entries: AppEventEntry[] = [];
  contiguous: number;
  /** Events the device no longer had when asked (its ring keeps 32). */
  lost = 0;
  private seen = new Set<number>();

  /** @param baseline the device's event seq when the session started; older events are not shown */
  constructor(app: string, baseline: number) {
    this.app = app;
    this.contiguous = Math.max(0, baseline);
  }

  /** Adds events (any app, any order); true when this app's list changed. */
  add(events: readonly AppEventEntry[]): boolean {
    let changed = false;
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      if (event.seq <= this.contiguous || this.seen.has(event.seq)) continue;
      this.seen.add(event.seq);
      if (event.app === this.app) {
        this.entries.push(event);
        changed = true;
      }
    }
    if (changed) {
      this.entries.sort((a, b) => a.seq - b.seq);
      if (this.entries.length > IDE_MAX_EVENTS) this.entries = this.entries.slice(-IDE_MAX_EVENTS);
    }
    this.advance();
    return changed;
  }

  /**
   * An `app_events` page asked with `since_seq: contiguous`: whatever between
   * there and the page's seq it does not hold is gone for good.
   */
  addPage(page: AppEventPage): boolean {
    if (page.seq < this.contiguous) {
      // The device restarted: its seqs began again.
      this.reset(0);
    }
    const changed = this.add(page.events);
    if (page.seq > this.contiguous) {
      for (let seq = this.contiguous + 1; seq <= page.seq; seq += 1) {
        if (!this.seen.has(seq)) this.lost += 1;
      }
      this.contiguous = page.seq;
      this.prune();
    }
    return changed;
  }

  /**
   * The since_seq to ask with when the device is at `latest` (or, without it,
   * when a newer event already arrived past a hole), or null when nothing is missing.
   */
  missingSince(latest?: number | null): number | null {
    const known = latest !== null && latest !== undefined && Number.isFinite(latest) ? latest : 0;
    const newest = Math.max(known, ...this.seen);
    return newest > this.contiguous ? this.contiguous : null;
  }

  clear() {
    this.entries = [];
    this.lost = 0;
  }

  reset(baseline: number) {
    this.entries = [];
    this.seen.clear();
    this.lost = 0;
    this.contiguous = Math.max(0, baseline);
  }

  private advance() {
    while (this.seen.has(this.contiguous + 1)) this.contiguous += 1;
    this.prune();
  }

  private prune() {
    for (const seq of this.seen) if (seq <= this.contiguous) this.seen.delete(seq);
  }
}

/**
 * An app NH IDE started on a device (Run) and has not stopped. Kept in this
 * browser so a run outlives the page: the Device tab takes it back up when it
 * shows the same app again and the device says it still runs.
 */
export type IdeRun = { uid: string; appId: string; deviceName: string };

export const IDE_RUNS_KEY = "nhos-ide-runs";
const IDE_MAX_RUNS = 32;

type RunStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): RunStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadIdeRuns(storage: RunStorage | null = browserStorage()): IdeRun[] {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(IDE_RUNS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item): item is IdeRun => Boolean(item) && typeof item.uid === "string" && typeof item.appId === "string" && item.uid !== "" && item.appId !== "")
      .map((item) => ({ uid: item.uid, appId: item.appId, deviceName: typeof item.deviceName === "string" ? item.deviceName : item.uid }));
  } catch {
    return [];
  }
}

function saveIdeRuns(runs: IdeRun[], storage: RunStorage | null) {
  try {
    storage?.setItem(IDE_RUNS_KEY, JSON.stringify(runs.slice(-IDE_MAX_RUNS)));
  } catch {
    // Not remembered: the run is still on the device, only not taken back up.
  }
}

/** One run per device and app, newest last. */
export function addIdeRun(run: IdeRun, storage: RunStorage | null = browserStorage()) {
  saveIdeRuns([...loadIdeRuns(storage).filter((item) => !(item.uid === run.uid && item.appId === run.appId)), run], storage);
}

export function removeIdeRun(uid: string, appId: string, storage: RunStorage | null = browserStorage()) {
  saveIdeRuns(loadIdeRuns(storage).filter((item) => !(item.uid === uid && item.appId === appId)), storage);
}
