import { useEffect, useState } from "react";
import { formatDuration } from "../lib/recordingAnalysis";

// The elapsed time of a recording in progress, ticking once a second (as NH
// Studio and Pocket). `startedAtMs` is the server's clock (the device entry's
// recording_started_at_ms); a browser clock a little ahead or behind shifts
// it by that much, never below zero. Mount it only while recording.
export function RecordingElapsed({ startedAtMs }: { startedAtMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="recording-elapsed" role="timer">
      <span className="recording-elapsed-dot" aria-hidden="true" />
      {formatDuration(Math.max(0, now - startedAtMs), false)}
    </span>
  );
}
