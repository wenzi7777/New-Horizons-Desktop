import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

async function load() {
  const server = await createServer({ root: process.cwd(), logLevel: "error" });
  try {
    return {
      ide: await server.ssrLoadModule("/src/lib/ideDevice.ts"),
      apps: await server.ssrLoadModule("/src/lib/deviceApps.ts"),
      routes: await server.ssrLoadModule("/src/lib/ideRoutes.ts"),
      sdk: await server.ssrLoadModule("/src/sdk/lib/index.mjs"),
    };
  } finally {
    await server.close();
  }
}

const modules = load();

// AppManager::statusJson with {"outputs": "steps"}: AppVm::statusJson adds
// "outputs" inside state_detail, one per node, in node-table order.
const LIST_WITH_OUTPUTS = {
  status: "ok",
  data: {
    event_seq: 12,
    apps: [
      { name: "glow", state: "running", state_detail: { package: "glow", nodes: 1 } },
      {
        name: "steps", state: "running",
        state_detail: {
          package: "steps", nodes: 3,
          vm: { fault: "none" },
          outputs: [
            { op: "threshold", result: 1, bool: true },
            { op: "counter", result: 42, bool: false },
            { op: "let", result: 0.125, bool: false },
          ],
        },
      },
    ],
  },
};

test("app_list outputs are named by the package's symbols", async () => {
  const { apps } = await modules;
  const symbols = [
    { name: "heel", kind: "Threshold", type: "boolean" },
    { name: "count", kind: "Counter", type: "number" },
  ];
  const values = apps.parseAppOutputs(LIST_WITH_OUTPUTS, "steps", symbols);
  assert.equal(values.length, 3);
  assert.deepEqual(values[0], { name: "heel", kind: "Threshold", op: "threshold", value: 1, bool: true, type: "boolean" });
  assert.equal(values[1].name, "count");
  assert.equal(values[1].value, 42);
  // A node the symbols do not cover keeps its index.
  assert.equal(values[2].name, "#2");
  assert.equal(values[2].value, 0.125);
  assert.deepEqual(apps.parseAppOutputs(LIST_WITH_OUTPUTS, "glow", symbols), []);
  assert.deepEqual(apps.parseAppOutputs(LIST_WITH_OUTPUTS, "missing", symbols), []);
  assert.deepEqual(apps.parseAppOutputs(null, "steps", symbols), []);
  assert.equal(apps.appListEventSeq(LIST_WITH_OUTPUTS), 12);
  assert.equal(apps.appListEventSeq({ data: {} }), null);
});

test("a fault's pc maps to app.nhs:line:col through the build's line map", async () => {
  const { ide, sdk } = await modules;
  const source = [
    "export const manifest = { id: \"fault_demo\", name: \"Fault demo\", version: \"1.0.0\", author: \"t\", summary: \"s\" };",
    "let n = 0;",
    "on(\"frame\", () => {",
    "  n = n + 1;",
    "});",
    "",
  ].join("\n");
  let lines;
  try {
    ({ debug: { lines } } = sdk.compileSource(source, { cellCount: 4 }));
  } catch {
    lines = null;
  }
  // Independent of the compiler: a hand-made map.
  const map = [[0, 3, 1], [5, 4, 3], [12, 4, 7]];
  assert.deepEqual(ide.faultLocation(map, 6), { label: "app.nhs:4:3", line: 4 });
  assert.deepEqual(ide.faultLocation(map, 12), { label: "app.nhs:4:7", line: 4 });
  assert.deepEqual(ide.faultLocation(map, 0), { label: "app.nhs:3:1", line: 3 });
  assert.deepEqual(ide.faultLocation([], 7), { label: "pc 7", line: null });
  assert.deepEqual(ide.faultLocation(null, undefined), { label: "pc ?", line: null });
  if (lines && lines.length) {
    const last = lines[lines.length - 1];
    const at = ide.faultLocation(lines, last[0]);
    assert.equal(at.line, last[1]);
    assert.match(at.label, /^app\.nhs:\d+/);
  }
});

test("a device with Developer option off cannot be targeted", async () => {
  const { ide } = await modules;
  const ready = { firmwareVersion: "v2.6.0", devMode: true, isControlUnavailable: false };
  assert.equal(ide.ideTargetBlocker(ready, "2.1.0"), "");
  assert.equal(ide.ideTargetBlocker({ ...ready, devMode: false }, "2.1.0"), "devMode");
  assert.equal(ide.ideTargetBlocker({ ...ready, isControlUnavailable: true }, "2.1.0"), "offline");
  assert.equal(ide.ideTargetBlocker({ ...ready, firmwareVersion: "v2.0.0" }, "2.1.0"), "firmware");
  assert.equal(ide.ideTargetBlocker({ ...ready, firmwareVersion: "" }, ""), "firmware");
  // No min_os: the registry's own minimum.
  assert.equal(ide.ideMinFirmware(""), "v1.1.0");
  assert.equal(ide.ideMinFirmware("2.1.0"), "v2.1.0");
  assert.equal(ide.ideMinFirmware("v0.9.0"), "v1.1.0");
});

function event(seq, app, name = "log", extra = {}) {
  return { seq, ms: seq * 10, frameSeq: seq, app, event: name, detail: `e${seq}`, ...extra };
}

test("the event log keeps one app's events and pages in what the stream skipped", async () => {
  const { ide } = await modules;
  const log = new ide.AppEventLog("steps", 10);
  // Before the session: ignored.
  assert.equal(log.add([event(9, "steps")]), false);
  assert.equal(log.add([event(11, "steps"), event(12, "glow")]), true);
  assert.deepEqual(log.entries.map((e) => e.seq), [11]);
  assert.equal(log.contiguous, 12);
  assert.equal(log.missingSince(12), null);
  // 13 and 14 were on frames the backend coalesced away.
  log.add([event(15, "steps")]);
  assert.equal(log.missingSince(null), 12);
  assert.equal(log.missingSince(16), 12);
  log.addPage({ seq: 16, dropped: 0, events: [event(13, "steps"), event(14, "glow"), event(15, "steps"), event(16, "steps")] });
  assert.deepEqual(log.entries.map((e) => e.seq), [11, 13, 15, 16]);
  assert.equal(log.contiguous, 16);
  assert.equal(log.lost, 0);
  // The device's ring no longer has 17..18.
  log.addPage({ seq: 20, dropped: 2, events: [event(19, "steps"), event(20, "steps")] });
  assert.equal(log.lost, 2);
  assert.equal(log.contiguous, 20);
  // Duplicates from the stream after a page are ignored.
  assert.equal(log.add([event(20, "steps")]), false);
  // A restart: seqs begin again.
  log.addPage({ seq: 2, dropped: 0, events: [event(1, "steps"), event(2, "steps")] });
  assert.deepEqual(log.entries.map((e) => e.seq), [1, 2]);
});

test("streamed app events parse like app_events pages", async () => {
  const { apps } = await modules;
  const streamed = { seq: 7, ms: 1200, frame_seq: 88, app: "steps", event: "fault", detail: "bounds", value: 42 };
  assert.deepEqual(apps.parseAppEventEntry(streamed), { seq: 7, ms: 1200, frameSeq: 88, app: "steps", event: "fault", detail: "bounds", value: 42 });
  assert.equal("value" in apps.parseAppEventEntry({ ...streamed, value: null }), false);
});

test("/studio and /sdk redirect to /ide", async () => {
  const { routes } = await modules;
  assert.equal(routes.IDE_PATH, "/ide");
  assert.deepEqual([...routes.LEGACY_IDE_PATHS].sort(), ["/sdk", "/studio"]);
  assert.equal(routes.ideRedirectTarget("?x=1"), "/ide?x=1");
  assert.equal(routes.ideRedirectTarget(), "/ide");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /LEGACY_IDE_PATHS\.map\(\(path\) => \(\s*<Route key=\{path\} path=\{path\} element=\{<LegacyIdeRedirect \/>\} \/>/);
  assert.match(app, /path=\{IDE_PATH\}/);
  assert.match(app, /to: IDE_PATH, labelKey: "navSdk"/);
});

test("NH IDE runs are remembered one per device and app", async () => {
  const { ide } = await modules;
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  ide.addIdeRun({ uid: "A", appId: "pedometer", deviceName: "NHOS-A" }, storage);
  ide.addIdeRun({ uid: "B", appId: "pedometer", deviceName: "NHOS-B" }, storage);
  ide.addIdeRun({ uid: "A", appId: "pedometer", deviceName: "NHOS-A2" }, storage);
  assert.deepEqual(ide.loadIdeRuns(storage).map((run) => `${run.uid}:${run.deviceName}`), ["B:NHOS-B", "A:NHOS-A2"]);
  ide.removeIdeRun("B", "pedometer", storage);
  assert.deepEqual(ide.loadIdeRuns(storage).map((run) => run.uid), ["A"]);
  store.set(ide.IDE_RUNS_KEY, "not json");
  assert.deepEqual(ide.loadIdeRuns(storage), []);
  store.set(ide.IDE_RUNS_KEY, JSON.stringify([{ uid: "", appId: "x" }, { uid: "C", appId: "y" }]));
  assert.deepEqual(ide.loadIdeRuns(storage), [{ uid: "C", appId: "y", deviceName: "C" }]);
});
