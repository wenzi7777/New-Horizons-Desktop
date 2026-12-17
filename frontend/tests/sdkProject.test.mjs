import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

async function load() {
  const server = await createServer({ root: process.cwd(), logLevel: "error" });
  try {
    return {
      project: await server.ssrLoadModule("/src/lib/sdkProject.ts"),
      language: await server.ssrLoadModule("/src/lib/appLanguage.ts"),
      emulator: await server.ssrLoadModule("/src/lib/sdkEmulator.ts"),
      sdk: await server.ssrLoadModule("/src/sdk/lib/index.mjs"),
      state: await server.ssrLoadModule("@codemirror/state"),
    };
  } finally {
    await server.close();
  }
}

const modules = load();

test("both new-app templates are accepted by the device as written", async () => {
  // An author's first sight of the SDK must not be an error.
  const { project, sdk } = await modules;
  const flow = sdk.analyzeFlow(project.flowTemplate("my_app", "jane"));
  assert.equal(flow.ok, true, JSON.stringify(flow.diagnostics));
  assert.ok(flow.package.manifest.capabilities.includes("drive_led"));
  const readout = sdk.analyzeReadout(project.readoutTemplate("my_readout", "jane"));
  assert.equal(readout.ok, true, JSON.stringify(readout.diagnostics));
});

test("an author name with spaces is made into one word", async () => {
  const { project, sdk } = await modules;
  const analysis = sdk.analyzeFlow(project.flowTemplate("my_app", "Jane Doe"));
  assert.equal(analysis.ok, true, JSON.stringify(analysis.diagnostics));
  assert.equal(analysis.package.manifest.author, "Jane_Doe");
});

test("the app id is read without compiling, from any kind", async () => {
  const { project } = await modules;
  assert.equal(project.appIdOf({ source: '// hi\nexport const manifest = {\n  id: "heel_strike",\n};' }), "heel_strike");
  // Single quotes are TypeScript too, and a per-locale name nests braces.
  assert.equal(project.appIdOf({ source: "export const manifest = { name: { en: 'x', ja: 'y' }, id: 'grip' }" }), "grip");
  assert.equal(project.appIdOf({ source: 'export const manifest = { id: "sysmon" };\nexport const panel = {};' }), "sysmon");
  // Mid-edit (the manifest not closed yet), the id is still found.
  assert.equal(project.appIdOf({ source: 'export const manifest = { id: "sysmon", ' }), "sysmon");
});

test("new drafts get an id no other draft uses", async () => {
  const { project } = await modules;
  const drafts = [
    { kind: "flow", source: 'export const manifest = { id: "my_app" };' },
    { kind: "flow", source: 'export const manifest = { id: "my_app2" };' },
  ];
  assert.equal(project.freshAppId(drafts), "my_app3");
  assert.equal(project.freshAppId([]), "my_app");
});

test("only an .nhs is opened as a source, its kind read from what it exports", async () => {
  const { project } = await modules;
  assert.equal(project.kindOfFile("tilt.nhs", 'export const manifest = { id: "tilt" };\non("frame", () => {});'), "flow");
  assert.equal(project.kindOfFile("mon.NHS", 'export const manifest = { id: "m" };\nexport const panel = {};'), "panel");
  assert.equal(project.kindOfFile("s.nhs", 'export const manifest = { id: "s" };\nexport const readout = {};'), "readout");
  // The formats app.nhs replaced are not accepted any more.
  assert.equal(project.kindOfFile("app.ts", "anything"), null);
  assert.equal(project.kindOfFile("tilt.nhapp", 'export const manifest = { id: "tilt" };'), null);
  assert.equal(project.kindOfFile("readout.json", '{"kind": "readout"}'), null);
  // A .nha is a compiled package, not a source: there is nothing to edit.
  assert.equal(project.kindOfFile("app.nha", '{"kind": "flow"}'), null);
});

test("drafts saved before app.nhs come back as app.nhs", async () => {
  const { project, sdk } = await modules;
  const flow = project.upgradeProject({ id: "a", kind: "flow", updatedAt: 1,
    source: '/// <reference path="../../sdk/types/nhos.d.ts" />\nexport const manifest = { id: "a", name: "A", version: "1.0.0", author: "x", summary: "s" } as const;\non("frame", () => { event("e", matrix.total() > 1); });\n' });
  assert.ok(!flow.source.includes("reference") && !flow.source.includes("as const"));
  assert.equal(sdk.analyzeFlow(flow.source).ok, true);
  const { manifest, view } = sdk.readSource(project.panelTemplate("p", "x"));
  const doc = { nhapp: 1, kind: "panel", manifest, panel: view };
  const panel = project.upgradeProject({ id: "p", kind: "panel", updatedAt: 1, source: JSON.stringify(doc, null, 2) });
  assert.equal(panel.kind, "panel");
  assert.equal(sdk.analyzePanel(panel.source).ok, true, JSON.stringify(sdk.analyzePanel(panel.source).diagnostics));
  // A current source is left exactly as it is.
  const current = { id: "c", kind: "flow", updatedAt: 1, source: project.flowTemplate("c", "x") };
  assert.equal(project.upgradeProject(current), current);
});

test("export carries the exact bytes the library build would publish", async () => {
  const { project, sdk } = await modules;
  const draft = project.newProject("flow", project.flowTemplate("my_app", "jane"));
  const analysis = sdk.analyzeFlow(draft.source);
  const files = project.exportFiles(draft, analysis);
  assert.deepEqual(files.map((file) => file.filename), ["app.nhs", "app.nha", "README.md"]);
  assert.deepEqual(files[1].content, analysis.bytes);
  assert.equal(new TextDecoder().decode(files[1].content), sdk.canonicalText(analysis.package));
  // The package carries code, not a node list: events come from the source.
  assert.match(files[2].content, /## Events\n\n- `pressed`/);
  assert.ok(!files[2].content.includes("## Asks at install"));
});

test("the README lists what an app asks the operator for", async () => {
  const { project, sdk } = await modules;
  const source = project.flowTemplate("logger", "jane").replace(
    'event("pressed", down);',
    'event("pressed", down);\n  if (pressed.rose) store.append("taps", front.sum());',
  );
  const analysis = sdk.analyzeFlow(source);
  assert.equal(analysis.ok, true, JSON.stringify(analysis.diagnostics));
  const readme = project.exportFiles(project.newProject("flow", source), analysis).find((file) => file.filename === "README.md").content;
  assert.match(readme, /## Asks at install\n\n- `storage`/);
});

test("nothing is exported while the device would refuse the app", async () => {
  const { project, sdk } = await modules;
  const draft = project.newProject("flow", project.flowTemplate("my_app", "jane").replace("Color.Green", "Color.Purple"));
  const analysis = sdk.analyzeFlow(draft.source);
  assert.equal(analysis.ok, false);
  assert.deepEqual(project.exportFiles(draft, analysis), []);
});

test("device targets come from each device's matrix shape", async () => {
  const { project } = await modules;
  const targets = project.deviceTargets([
    { uid: "A", displayName: "Left insole", firmwareVersion: "v1.2.3", raw: { matrix_shape: { rows: 14, cols: 14 } } },
    { uid: "B", displayName: "Unknown", raw: {} },
    { uid: "C", displayName: "Mat", raw: { last_status: { matrix_shape: { rows: 15, cols: 15 } } } },
  ]);
  assert.deepEqual(targets.map((t) => [t.key, t.rows * t.cols]), [["device:A", 196], ["device:C", 225]]);
  // Carried so the Build tab can warn before an install would be refused.
  assert.equal(targets[0].firmware, "v1.2.3");
  assert.equal(targets[1].firmware, undefined);
});

test("device targets name the board when its hardware model is known", async () => {
  const { project } = await modules;
  const [known, unknown] = project.deviceTargets([
    { uid: "A", displayName: "NHOS-A", hardwareModel: "VD-CTL/R v1.5.F 2026.7", raw: { matrix_shape: { rows: 2, cols: 2 } } },
    { uid: "B", displayName: "NHOS-B", hardwareModel: "TIA-CTL v9.9 2027.1", raw: { matrix_shape: { rows: 5, cols: 5 } } },
  ]);
  assert.equal(known.label, "NHOS-A · v1.5.F · 2 × 2");
  assert.equal(known.board.externalLeds, 9);
  // A board this list does not know yet still gets a short name.
  assert.equal(unknown.label, "NHOS-B · v9.9 · 5 × 5");
  assert.equal(unknown.board, undefined);
  // Every name the firmware has used for a board names the same board.
  const renamed = project.deviceTargets([
    { uid: "C", displayName: "NHOS-C", hardwareModel: "TIA-CTL v1.5.F 2026.7", raw: { matrix_shape: { rows: 2, cols: 2 } } },
    { uid: "D", displayName: "NHOS-D", hardwareModel: "TIA-CTL/R v1.5.F 2026.7", raw: { matrix_shape: { rows: 2, cols: 2 } } },
  ]);
  for (const target of renamed) assert.equal(target.board.externalLeds, 9);
});

test("boards mirror the firmware's BoardConfig.h", async () => {
  const { project } = await modules;
  const shapes = Object.fromEntries(project.BOARDS.map((b) => [b.id, [b.rows, b.cols, b.oled, b.button, b.externalLeds]]));
  assert.deepEqual(shapes, {
    v23d: [15, 15, false, false, 0],
    v10f: [10, 21, true, true, 3],
    v15f: [14, 14, true, true, 9],
    v20f: [14, 14, true, true, 9],
    v22c: [10, 12, false, false, 0],
    v21: [10, 12, false, false, 0],
  });
});

test("a virtual device's matrix stays within its board", async () => {
  const { project } = await modules;
  const board = project.boardById("v21");
  assert.deepEqual(project.clampShape(board, 40, 0), { rows: 10, cols: 1 });
  assert.deepEqual(project.clampShape(board, 3.7, 5), { rows: 3, cols: 5 });
  const target = project.virtualTarget({ ...project.defaultVirtualDevice(), boardId: "v21", rows: 4, cols: 6 }, "Virtual");
  assert.equal(target.key, project.VIRTUAL_TARGET_KEY);
  assert.equal(target.label, "Virtual · v2.1 GCU LTS · 4 × 6");
  assert.equal(target.rows * target.cols, 24);
});

test("the runtime share shrinks as more apps run", async () => {
  const { project } = await modules;
  const shares = project.runtimeShares(60);
  // Sample counts only: v2.1.0 has no fixed number of apps.
  assert.deepEqual(shares.map((s) => s.apps), [1, 2, 4, 8]);
  // 250 permille of a 60 Hz frame, divided among the running apps.
  assert.equal(shares[0].us, 4166);
  assert.equal(shares[2].us, 1041);
  assert.equal(shares[3].us, 520);
});

test("diagnostics land on the characters the compiler pointed at", async () => {
  const { language, state } = await modules;
  const doc = state.Text.of(["export const manifest = {", "};", "let a = nope;"]);
  const [diagnostic] = language.toCmDiagnostics(doc, [
    { severity: "error", message: "unknown name 'nope'", line: 3, col: 9, endCol: 13, code: null },
  ]);
  assert.equal(doc.sliceString(diagnostic.from, diagnostic.to), "nope");
  // An error with no place in the source still shows, on the first line.
  const [whole] = language.toCmDiagnostics(doc, [
    { severity: "error", message: "over_budget", line: null, col: null, endCol: null, code: "over_budget" },
  ]);
  assert.equal(whole.from, 0);
});

test("every name the language has is documented in the editor", async () => {
  // Completion and the Reference tab both read nhos.d.ts; a name the
  // compiler knows but the declarations miss would show up blank in both.
  // Math and Float32Array are standard JavaScript.
  const { language, sdk } = await modules;
  const L = sdk.LANGUAGE;
  const standard = new Set(["Math", "Float32Array"]);
  const missing = [
    ...L.globals.filter((name) => !standard.has(name) && !language.apiEntry(name)
      && !(L.members[name] ?? []).some((member) => language.apiEntry(`${name}.${member}`))),
    ...L.classes.filter((name) => !standard.has(name) && !language.apiEntry(name)),
    ...Object.entries(L.members).filter(([owner]) => !standard.has(owner))
      .flatMap(([owner, members]) => members.filter((member) => !language.apiEntry(`${owner}.${member}`)).map((member) => `${owner}.${member}`)),
  ];
  assert.deepEqual(missing, []);
});

test("the reference marks what needs the operator's consent, and only that", async () => {
  const { language, sdk } = await modules;
  const asks = language.API_REFERENCE.flatMap((section) => section.entries).filter((entry) => entry.ask).map((entry) => entry.name.split(".")[0]);
  assert.deepEqual([...new Set(asks)].sort(), ["device", "i2c", "store", "uart"]);
  assert.equal(language.apiEntry("app.publish").ask, false);
  // The library's own first section is for the type checker, not authors.
  assert.equal(language.API_REFERENCE.some((section) => /typescript/i.test(section.title)), false);
  assert.equal(language.apiEntry("Threshold").signature, "new Threshold(on: number, hysteresis?: number)");
  assert.ok(sdk.DANGEROUS_CAPABILITIES.includes("io_uart"));
});

test("regions are outlined where the device resolves them", async () => {
  const { emulator } = await modules;
  const source = [
    "const front = new Region({ rows: [0, 6], cols: [0, 14] });",
    "// const ghost = new Region({ rows: [1, 1] });",
    "const heel = new Region({ rows: [50, 100], cols: [0, 100], percent: true });",
    "const band = new Region({ cols: [2, 3] });",
  ].join("\n");
  assert.deepEqual(emulator.regionsOf(source, 15, 15), {
    front: { r0: 0, r1: 6, c0: 0, c1: 14 },
    // floor(50% of 15) .. ceil(100% of 15) - 1, as flowmath.resolveSpan.
    heel: { r0: 7, r1: 14, c0: 0, c1: 14 },
    band: { r0: 0, r1: 14, c0: 2, c1: 3 },
  });
});

test("the editor marks the emit or event call that fired", async () => {
  const { emulator, project } = await modules;
  const source = project.flowTemplate("my_app", "jane");
  const line = source.split("\n").findIndex((text) => text.includes('event("pressed"')) + 1;
  assert.deepEqual([...emulator.linesForEvents(source, [{ event: "pressed" }])], [line]);
  assert.deepEqual([...emulator.linesForEvents(source, [{ event: "other" }])], []);
  assert.deepEqual(project.emittedEvents('emit("a", 1); // emit("b", 2)\nevent("a", x); event(\'c\', y);'), ["a", "c"]);
});

test("manifest fields read and write back in a flow app", async () => {
  const { project, sdk } = await modules;
  const flow = { kind: "flow", source: project.flowTemplate("my_app", "jane") };
  assert.deepEqual(project.readManifestFields(flow), {
    name: "My App",
    author: "jane",
    summary: "What this app does, in one line.",
  });
  let source = project.writeManifestField(flow, "author", "Nick Xu");
  source = project.writeManifestField({ kind: "flow", source }, "name", "Grip \"Meter\"");
  source = project.writeManifestField({ kind: "flow", source }, "summary", "Counts grips.");
  const fields = project.readManifestFields({ kind: "flow", source });
  assert.deepEqual(fields, { name: "Grip Meter", author: "Nick_Xu", summary: "Counts grips." });
  // Still a valid app, and nothing outside the header moved.
  const analysis = sdk.analyzeFlow(source);
  assert.equal(analysis.ok, true, JSON.stringify(analysis.diagnostics));
  assert.equal(analysis.package.manifest.author, "Nick_Xu");
  assert.ok(source.includes("led.set(Color.Green, down);"));
});

test("manifest fields read and write back in a readout", async () => {
  const { project, sdk } = await modules;
  const readout = { kind: "readout", source: project.readoutTemplate("my_readout", "jane") };
  const source = project.writeManifestField(readout, "author", "nick");
  assert.equal(project.readManifestFields({ kind: "readout", source }).author, "nick");
  assert.equal(sdk.analyzeReadout(source).ok, true);
  // A source mid-edit is left alone rather than clobbered.
  assert.equal(project.writeManifestField({ kind: "readout", source: "export const manifest = { broken" }, "author", "x"), "export const manifest = { broken");
  // A per-locale name is edited in its "en" text, the others kept.
  const localised = 'export const manifest = { id: "a", name: { en: "Old", ja: "古い" }, author: "x" };';
  const renamed = project.writeManifestField({ kind: "readout", source: localised }, "name", "New");
  assert.equal(renamed, 'export const manifest = { id: "a", name: { en: "New", ja: "古い" }, author: "x" };');
  assert.equal(project.readManifestFields({ kind: "readout", source: renamed }).name, "New");
});

test("the panel template is accepted as written, by the SDK and by the Desktop's gate", async () => {
  const { project, sdk } = await modules;
  const source = project.panelTemplate("my_panel", "jane");
  const analysis = sdk.analyzePanel(source);
  assert.equal(analysis.ok, true, JSON.stringify(analysis.diagnostics));
  assert.equal(analysis.kind, "panel");
  assert.deepEqual(analysis.package.manifest.permissions, ["task_control"]);
  assert.equal(analysis.validation.minOs, sdk.panelset.PANEL_MIN_OS);
  // It shows both condition forms the author will copy from.
  const { view } = sdk.readSource(source);
  assert.ok(view.actions.some((action) => action.when && action.hidden_when));
});

test("every kind is one app.nhs, its kind read from what it exports", async () => {
  const { project } = await modules;
  assert.equal(project.kindOfSource(project.panelTemplate("p", "x")), "panel");
  assert.equal(project.kindOfSource(project.readoutTemplate("r", "x")), "readout");
  assert.equal(project.kindOfSource(project.flowTemplate("f", "x")), "flow");
  for (const kind of ["flow", "readout", "panel"]) assert.equal(project.sourceFilename(kind), "app.nhs");
  assert.equal(project.isViewKind("panel"), true);
  assert.equal(project.isViewKind("flow"), false);
});

test("a panel exports app.nhs and lists its permissions and actions", async () => {
  const { project, sdk } = await modules;
  const source = project.panelTemplate("my_panel", "jane");
  const draft = project.newProject("panel", source);
  const files = project.exportFiles(draft, sdk.analyzePanel(source));
  assert.deepEqual(files.map((file) => file.filename), ["app.nhs", "app.nha", "README.md"]);
  const readme = files.find((file) => file.filename === "README.md").content;
  assert.ok(readme.includes("## Permissions") && readme.includes("`task_control`"));
  assert.ok(readme.includes("(`task_stop`)"));
});
