import { useEffect, useRef, useState } from "react";

import { type AppViewState, isUnknownCommand, parseAppView } from "./deviceApps";
import type { CommandRunner } from "./deviceFileTransfer";

/** The fastest a live view asks; a slow link (ESP-NOW via a Hub) slows it further. */
export const MIN_POLL_MS = 1000;
export const POLL_TIMEOUT_MS = 4000;
/** One point per poll: about a minute of history at the fastest rate. */
const HISTORY_POINTS = 60;

/**
 * Runs `task` again and again while `enabled`: never faster than `minMs`, and
 * at twice the last answer's round trip, so a poll never takes more than half
 * the link (a UDP device answers in tens of ms, a Hub hop in hundreds). Skipped
 * while `paused()` is true or the page is hidden. `task` returns true when the
 * device answered (only then does the round trip count).
 */
export function useAdaptivePoll(
  enabled: boolean,
  task: () => Promise<boolean>,
  paused: () => boolean = () => false,
  minMs = MIN_POLL_MS,
) {
  const taskRef = useRef(task);
  taskRef.current = task;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let timer = 0;
    let intervalMs = minMs;
    const tick = async () => {
      if (cancelled) return;
      if (!pausedRef.current() && document.visibilityState === "visible") {
        const started = performance.now();
        try {
          const answered = await taskRef.current();
          if (answered) intervalMs = Math.max(minMs, Math.round((performance.now() - started) * 2));
        } catch {
          // Retried on the next tick.
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), intervalMs);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, minMs]);
}

/**
 * The device's app_view (what the apps draw on the OLED and LEDs, and their
 * load), polled while `enabled`, with a short load history per app. Shared by
 * the device's Apps section and NH IDE's Device tab.
 */
export function useAppViewPoll({
  enabled,
  poll,
  paused,
}: {
  enabled: boolean;
  /** A background runner: skips rather than queues behind an operator's command. */
  poll?: CommandRunner;
  paused?: () => boolean;
}) {
  const [view, setView] = useState<AppViewState | null>(null);
  const [history, setHistory] = useState<Map<string, number[]>>(() => new Map());
  const [unsupported, setUnsupported] = useState(false);
  const pollRef = useRef(poll);
  pollRef.current = poll;

  useAdaptivePoll(enabled && !unsupported && Boolean(poll), async () => {
    const pollNow = pollRef.current;
    if (!pollNow) return false;
    const response = await pollNow({ command: "app_view" }, POLL_TIMEOUT_MS);
    const result = response.result;
    if (!result) return false;
    if (isUnknownCommand(result)) {
      setUnsupported(true);
    } else if (result.status !== "error" && result.ok !== false) {
      const parsed = parseAppView(result);
      setView(parsed);
      if (parsed.load) {
        setHistory((previous) => {
          const next = new Map(previous);
          for (const entry of parsed.load?.apps ?? []) {
            const points = [...(next.get(entry.name) ?? []), entry.load];
            next.set(entry.name, points.slice(-HISTORY_POINTS));
          }
          return next;
        });
      }
    }
    return true;
  }, paused);

  return { view, history, unsupported };
}
