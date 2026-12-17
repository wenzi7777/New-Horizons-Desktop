import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Cpu, FilePlus2, FolderOpen, Library, Sparkles, Trash2, UserRound, X } from "lucide-react";

import { AiPromptDialog } from "../components/sdk/AiPromptDialog";
import { BuildPanel } from "../components/sdk/BuildPanel";
import { StudioAuthorDialog } from "../components/sdk/StudioAuthorDialog";
import { CodeEditor, type CodeEditorHandle } from "../components/sdk/CodeEditor";
import { DevicePanel } from "../components/sdk/DevicePanel";
import { EmulatorPanel } from "../components/sdk/EmulatorPanel";
import { ReferencePanel } from "../components/sdk/ReferencePanel";
import { ConfirmModal } from "../components/ConfirmModal";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { useLocalised, type AppCatalogEntry } from "../lib/appLibrary";
import { AUTO_FILLED_AUTHORS, loadStudioAuthor, saveStudioAuthor } from "../lib/sdkAuthor";
import { useDevicesPolling } from "../lib/device";
import {
  appIdOf,
  deviceTargets,
  flowTemplate,
  freshAppId,
  kindOfFile,
  loadActiveProjectId,
  loadProjects,
  loadTargetKey,
  loadVirtualDevice,
  newProject,
  readManifestFields,
  isViewKind,
  panelTemplate,
  readoutTemplate,
  saveActiveProjectId,
  saveProjects,
  saveTargetKey,
  saveVirtualDevice,
  sourceFilename,
  viewKindOfSource,
  virtualTarget,
  writeManifestField,
  type MatrixTarget,
  type SdkKind,
  type SdkProject,
} from "../lib/sdkProject";
import { analyzeFlow, analyzePanel, analyzeReadout, type Analysis } from "../sdk/lib/index.mjs";

type Tab = "build" | "emulator" | "device" | "reference";

const ANALYZE_DELAY_MS = 150;
const SAVE_DELAY_MS = 400;

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function analyze(project: SdkProject, cellCount: number): Analysis {
  if (project.kind === "flow") return analyzeFlow(project.source, { cellCount });
  // Either validates by the document's own kind; the split only names intent.
  return project.kind === "panel" ? analyzePanel(project.source) : analyzeReadout(project.source);
}

function templateFor(kind: SdkKind): (appId: string, author: string) => string {
  return kind === "flow" ? flowTemplate : kind === "panel" ? panelTemplate : readoutTemplate;
}

const KIND_LABEL: Record<SdkKind, string> = { flow: "app.ts", readout: "readout", panel: "panel" };

function LibraryPicker({ onOpen, onClose }: { onOpen: (entry: AppCatalogEntry) => Promise<void>; onClose: () => void }) {
  const { t } = useI18n();
  const localised = useLocalised();
  const [items, setItems] = useState<AppCatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.appLibraryIndex()
      .then((catalog) => { if (!cancelled) setItems(catalog.items || []); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : "request_failed"); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="sdk-library-title" onClick={onClose}>
      <div className="modal-panel sdk-library-panel" onClick={(event) => event.stopPropagation()}>
        <header className="sdk-library-header">
          <h3 id="sdk-library-title">{t("sdkOpenFromLibrary")}</h3>
          <button type="button" className="button ghost compact icon-button" onClick={onClose} aria-label={t("sdkClose")}>
            <X size={16} strokeWidth={2} />
          </button>
        </header>
        <p className="sdk-hint">{t("sdkOpenFromLibraryHint")}</p>
        {error ? <p className="notice error">{t("appLibraryError")}: {error}</p> : null}
        {!items && !error ? <p className="sdk-hint">{t("loading")}</p> : null}
        <div className="sdk-library-list">
          {(items ?? []).map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="sdk-library-item"
              disabled={opening !== null}
              onClick={() => {
                setOpening(entry.id);
                onOpen(entry).catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : "request_failed");
                  setOpening(null);
                });
              }}
            >
              {entry.icon_url ? <img src={entry.icon_url} alt="" className="sdk-library-icon" /> : <span className="sdk-library-icon" />}
              <span className="sdk-library-text">
                <strong>{localised(entry.name)}</strong>
                <small>{entry.id} · v{entry.version} · {entry.kind ?? "flow"}</small>
              </span>
              {opening === entry.id ? <span className="sdk-hint">{t("loading")}</span> : null}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SdkPage() {
  const { t } = useI18n();
  // Who writes apps here: asked once per browser, never the (shared) login.
  const [studioAuthor, setStudioAuthor] = useState(loadStudioAuthor);
  const [editingAuthor, setEditingAuthor] = useState(() => loadStudioAuthor() === "");
  const author = studioAuthor || "author";
  const { normalized } = useDevicesPolling();
  const editorRef = useRef<CodeEditorHandle | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const [projects, setProjects] = useState<SdkProject[]>(() => {
    const stored = loadProjects();
    return stored.length ? stored : [newProject("flow", flowTemplate("my_app", loadStudioAuthor() || "author"))];
  });
  const [activeId, setActiveId] = useState<string>(() => {
    const remembered = loadActiveProjectId();
    return remembered ?? "";
  });
  const [tab, setTab] = useState<Tab>("build");
  const [targetKey, setTargetKey] = useState(loadTargetKey);
  const [virtual, setVirtual] = useState(loadVirtualDevice);
  const [picking, setPicking] = useState(false);
  const [prompting, setPrompting] = useState(false);
  const [aiRequest, setAiRequest] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<SdkProject | null>(null);
  const [storageFailed, setStorageFailed] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [markedLines, setMarkedLines] = useState<Set<number>>(() => new Set());
  const markLines = useCallback((lines: Set<number>) => {
    // Most frames emit nothing; skip the editor update when nothing changes.
    setMarkedLines((current) => (current.size === 0 && lines.size === 0 ? current : lines));
  }, []);
  // Where the app faulted on the device (Device tab), marked the same way.
  const [deviceMarkedLines, setDeviceMarkedLines] = useState<Set<number>>(() => new Set());
  const markDeviceLines = useCallback((lines: Set<number>) => {
    setDeviceMarkedLines((current) => (current.size === 0 && lines.size === 0 ? current : lines));
  }, []);

  const active = projects.find((project) => project.id === activeId) ?? projects[0];

  useEffect(() => { saveVirtualDevice(virtual); }, [virtual]);
  const selectTarget = useCallback((key: string) => {
    setTargetKey(key);
    saveTargetKey(key);
  }, []);

  // One device, picked in the Emulator, is what the app runs on there and what
  // the Build tab judges it against. A remembered device that is not (yet)
  // listed falls back to the virtual one without being forgotten.
  const targets = useMemo(() => deviceTargets(normalized), [normalized]);
  const found = targets.find((item) => item.key === targetKey)
    ?? (targetKey === "" && targets[0] ? targets[0] : virtualTarget(virtual, t("sdkEmuVirtual")));
  // The device list is re-derived every second (for "last seen" times), which
  // makes a new target object each time. Keyed on its values, so a board that
  // has not changed does not recompile the app -- which reset the emulator
  // and re-hashed the package once a second.
  const target = useMemo<MatrixTarget>(
    () => ({ key: found.key, rows: found.rows, cols: found.cols, label: found.label, firmware: found.firmware, board: found.board }),
    [found.key, found.rows, found.cols, found.label, found.firmware, found.board],
  );
  const cellCount = target.rows * target.cols;

  // Analysis runs on a short delay so typing stays smooth; the result is what
  // every panel and the editor's diagnostics show.
  const pending = useDebounced(active, ANALYZE_DELAY_MS);
  const analysis = useMemo(() => analyze(pending, cellCount), [pending, cellCount]);
  const lastGoodReport = useRef(analysis.report);
  if (analysis.report) lastGoodReport.current = analysis.report;

  const toSave = useDebounced(projects, SAVE_DELAY_MS);
  useEffect(() => {
    setStorageFailed(!saveProjects(toSave));
  }, [toSave]);
  useEffect(() => {
    if (active) saveActiveProjectId(active.id);
  }, [active]);

  const updateSource = useCallback((source: string) => {
    setProjects((current) => current.map((project) => (
      project.id === active.id
        // Changing "kind" between readout and panel in the JSON moves the
        // project with it: filename, emulator and prompt follow the document.
        ? { ...project, source, kind: isViewKind(project.kind) ? viewKindOfSource(source) ?? project.kind : project.kind, updatedAt: Date.now() }
        : project
    )));
  }, [active.id]);

  const saveAuthor = (next: string) => {
    saveStudioAuthor(next);
    setStudioAuthor(next);
    setEditingAuthor(false);
    // Apps still carrying an author the Studio filled in by itself (the old
    // login-based default or the placeholder) take the real name.
    setProjects((current) => current.map((project) => {
      const { author: current_author } = readManifestFields(project);
      if (!AUTO_FILLED_AUTHORS.has(current_author)) return project;
      const source = writeManifestField(project, "author", next);
      return source === project.source ? project : { ...project, source, updatedAt: Date.now() };
    }));
  };

  const addProject = useCallback((project: SdkProject) => {
    setProjects((current) => [project, ...current]);
    setActiveId(project.id);
    setTab("build");
  }, []);

  const createProject = (kind: SdkKind) => {
    const appId = freshAppId(projects, kind === "flow" ? "my_app" : `my_${kind}`);
    addProject(newProject(kind, templateFor(kind)(appId, author)));
  };

  const openFile = async (file: File) => {
    setOpenError(null);
    const text = await file.text();
    const kind = kindOfFile(file.name, text);
    if (!kind) {
      setOpenError(t("sdkOpenUnsupported").replace("{name}", file.name));
      return;
    }
    addProject(newProject(kind, text));
  };

  const openFromLibrary = async (entry: AppCatalogEntry) => {
    const { source } = await api.appLibrarySource(entry.id);
    addProject(newProject(source.kind, source.source, {
      appId: source.id,
      version: source.version,
      packageSha256: source.package_sha256,
    }));
    setPicking(false);
  };

  const deleteProject = (project: SdkProject) => {
    setProjects((current) => {
      const remaining = current.filter((item) => item.id !== project.id);
      return remaining.length ? remaining : [newProject("flow", flowTemplate("my_app", author))];
    });
    setConfirmDelete(null);
  };

  // The prompt quotes the editor as it is now, not as of the last debounce.
  const promptAnalysis = prompting
    ? (pending.id === active.id && pending.source === active.source ? analysis : analyze(active, cellCount))
    : null;
  const untouchedTemplate = active.source.trim() === ""
    || active.source === templateFor(active.kind)(appIdOf(active), author);

  const errorCount = analysis.diagnostics.filter((d) => d.severity === "error").length;
  const closePrompt = useCallback(() => setPrompting(false), []);
  const revealLine = (line: number) => editorRef.current?.revealLine(line);
  const tabs: { id: Tab; label: string }[] = [
    { id: "build", label: t("sdkTabBuild") },
    { id: "emulator", label: t("sdkTabEmulator") },
    { id: "device", label: t("sdkTabDevice") },
    { id: "reference", label: t("sdkTabReference") },
  ];

  return (
    <div className="sdk-page">
      <header className="app-store-header sdk-header">
        <div>
          <h1>{t("sdkTitle")}</h1>
          <p className="app-store-subtitle">{t("sdkSubtitle")}</p>
        </div>
        <div className="sdk-header-actions">
          <button type="button" className="button compact" onClick={() => createProject("flow")}>
            <FilePlus2 size={14} strokeWidth={2} />{t("sdkNewFlow")}
          </button>
          <button type="button" className="button compact" onClick={() => createProject("readout")}>
            <FilePlus2 size={14} strokeWidth={2} />{t("sdkNewReadout")}
          </button>
          <button type="button" className="button compact" onClick={() => createProject("panel")} title={t("sdkNewPanelHint")}>
            <FilePlus2 size={14} strokeWidth={2} />{t("sdkNewPanel")}
          </button>
          <button type="button" className="button compact" onClick={() => fileInput.current?.click()}>
            <FolderOpen size={14} strokeWidth={2} />{t("sdkOpenFile")}
          </button>
          <button type="button" className="button compact" onClick={() => setPicking(true)}>
            <Library size={14} strokeWidth={2} />{t("sdkOpenFromLibrary")}
          </button>
          <button type="button" className="button compact" onClick={() => setPrompting(true)}>
            <Sparkles size={14} strokeWidth={2} />{t("sdkAiPrompt")}
          </button>
          <button
            type="button"
            className="button compact"
            title={t("sdkAuthorTitle")}
            onClick={() => setEditingAuthor(true)}
          >
            <UserRound size={14} strokeWidth={2} />{studioAuthor || t("sdkAuthorUnset")}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".ts,.json,.nhapp"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void openFile(file);
            }}
          />
        </div>
      </header>

      {storageFailed ? <p className="notice warning">{t("sdkStorageFailed")}</p> : null}
      {openError ? <p className="notice error">{openError}</p> : null}

      <div className="sdk-workspace">
        <aside className="sdk-projects" aria-label={t("sdkProjects")}>
          <h2>{t("sdkProjects")}</h2>
          <ul>
            {projects.map((project) => {
              const selected = project.id === active.id;
              return (
                <li key={project.id} className={selected ? "active" : undefined}>
                  <button type="button" className="sdk-project" onClick={() => setActiveId(project.id)} aria-current={selected ? "true" : undefined}>
                    <span className="sdk-project-id">{appIdOf(project) || t("sdkUntitled")}</span>
                    <span className="sdk-project-kind">{KIND_LABEL[project.kind]}{project.origin ? ` · ${t("sdkFromLibrary")}` : ""}</span>
                  </button>
                  <button type="button" className="sdk-project-delete" onClick={() => setConfirmDelete(project)} aria-label={t("sdkDeleteProject")} title={t("sdkDeleteProject")}>
                    <Trash2 size={13} strokeWidth={2} />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="sdk-hint sdk-projects-note">{t("sdkDraftsNote")}</p>
        </aside>

        <section className="sdk-editor" aria-label={t("sdkEditor")}>
          <div className="sdk-editor-toolbar">
            <span className={`sdk-status-dot ${analysis.ok ? "ok" : "fail"}`} aria-hidden="true" />
            <strong className="sdk-mono">{sourceFilename(active.kind)}</strong>
            <span className="sdk-hint">
              {analysis.ok ? t("sdkStatusOk") : t("sdkStatusErrors").replace("{count}", String(errorCount))}
            </span>
            <button type="button" className="sdk-target" onClick={() => setTab("emulator")} title={t("sdkTargetHint")}>
              <Cpu size={13} strokeWidth={2} aria-hidden="true" />
              <span>{t("sdkTarget")}</span>
              <strong>{target.label}</strong>
            </button>
          </div>
          <CodeEditor
            ref={editorRef}
            docKey={active.id}
            value={active.source}
            language={active.kind === "flow" ? "ts" : "json"}
            diagnostics={pending.id === active.id && pending.source === active.source ? analysis.diagnostics : []}
            symbols={lastGoodReport.current}
            markedLines={tab === "emulator" ? markedLines : tab === "device" ? deviceMarkedLines : undefined}
            onChange={updateSource}
            ariaLabel={t("sdkEditor")}
          />
        </section>

        <section className="sdk-side" aria-label={t("sdkInspector")}>
          <div className="segmented-control sdk-tabs" role="tablist" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
            {tabs.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? "active" : undefined} onClick={() => setTab(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
          {tab === "build" ? (
            <BuildPanel
              project={active}
              analysis={analysis}
              target={target}
              onRevealLine={revealLine}
              onSourceChange={updateSource}
            />
          ) : null}
          {tab === "emulator" ? (
            <EmulatorPanel
              key={active.id}
              analysis={analysis}
              source={active.source}
              target={target}
              targets={targets}
              devices={normalized}
              virtual={virtual}
              onVirtualChange={setVirtual}
              onSelectTarget={selectTarget}
              onMarkLines={markLines}
            />
          ) : null}
          {/* Kept mounted on other tabs: a debug session outlives a look at Build. */}
          <div hidden={tab !== "device"}>
            <DevicePanel
              key={active.id}
              project={active}
              analysis={analysis}
              analysisCurrent={pending.id === active.id && pending.source === active.source}
              devices={normalized}
              cellCount={cellCount}
              onRevealLine={revealLine}
              onMarkLines={markDeviceLines}
            />
          </div>
          {tab === "reference" ? <ReferencePanel kind={active.kind} /> : null}
        </section>
      </div>

      {picking ? <LibraryPicker onOpen={openFromLibrary} onClose={() => setPicking(false)} /> : null}
      {editingAuthor ? (
        <StudioAuthorDialog
          current={studioAuthor}
          onSave={saveAuthor}
          onClose={studioAuthor ? () => setEditingAuthor(false) : null}
        />
      ) : null}
      {prompting && promptAnalysis ? (
        <AiPromptDialog
          kind={active.kind}
          target={target}
          source={active.source}
          diagnostics={promptAnalysis.diagnostics}
          author={author}
          request={aiRequest}
          onRequestChange={setAiRequest}
          defaultIncludeCurrent={!untouchedTemplate}
          onClose={closePrompt}
        />
      ) : null}
      {confirmDelete ? (
        <ConfirmModal
          title={t("sdkDeleteProject")}
          message={t("sdkDeleteProjectConfirm").replace("{name}", appIdOf(confirmDelete) || t("sdkUntitled"))}
          confirmLabel={t("delete")}
          cancelLabel={t("cancel")}
          onConfirm={() => deleteProject(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      ) : null}
      <a className="sdk-docs-link" href="https://github.com/wenzi7777/NHOS-App-Library/blob/main/docs/authoring.md" target="_blank" rel="noreferrer">
        <BookOpen size={14} strokeWidth={2} />{t("sdkAuthoringGuide")}
      </a>
    </div>
  );
}

export default SdkPage;
