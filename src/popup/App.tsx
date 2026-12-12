import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileStack,
  FileText,
  FolderCheck,
  FolderOpen,
  FolderOutput,
  Loader2,
  LogIn,
  Presentation,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { sortSelectedColumns } from "@/content/pesuDom";
import {
  clearDirectoryHandle,
  getDirectoryHandleStatus,
} from "@/shared/folderHandleStore";
import {
  MATERIAL_COLUMNS,
  type CapturedUnitSnapshot,
  type MaterialColumn,
  type MergeJobState,
  type RuntimeMessage,
  type SaveMode,
} from "@/shared/types";

const COLUMNS_STORAGE_KEY = "coursemerge_selected_columns";
const JOB_STORAGE_KEY = "coursemerge_active_job";
const SAVE_MODE_STORAGE_KEY = "coursemerge_save_mode";

export function App() {
  const supportsDirectoryPicker =
    typeof (window as { showDirectoryPicker?: unknown }).showDirectoryPicker ===
    "function";
  const [selectedColumns, setSelectedColumns] = useState<MaterialColumn[]>([
    "Slides",
  ]);
  const [saveMode, setSaveMode] = useState<SaveMode>("zip");
  const [snapshot, setSnapshot] = useState<CapturedUnitSnapshot | null>(null);
  const [pageNotice, setPageNotice] = useState<string | null>(null);
  const [sessionMissingOnPage, setSessionMissingOnPage] = useState(false);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [job, setJob] = useState<MergeJobState | null>(null);
  const [starting, setStarting] = useState(false);
  const [copiedDebug, setCopiedDebug] = useState(false);
  const [folderStatus, setFolderStatus] = useState<{
    linked: boolean;
    granted: boolean;
    name?: string;
  }>({ linked: false, granted: false });

  const inspectActiveTab = (cols: MaterialColumn[]) => {
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(async ([tab]) => {
        if (!tab?.id || !tab.url) {
          setPageNotice("Open a PESU Academy course unit page to begin.");
          return;
        }
        setActiveTabId(tab.id);

        if (!tab.url.includes("pesuacademy.com")) {
          setPageNotice("Navigate to pesuacademy.com and open a Course Unit.");
          return;
        }

        try {
          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            window.setTimeout(() => reject(new Error("timeout")), 1500);
          });

          const res = (await Promise.race([
            chrome.tabs.sendMessage(tab.id, {
              type: "COURSEMERGE_INSPECT_PAGE",
              selectedColumns: cols,
            } satisfies RuntimeMessage),
            timeoutPromise,
          ])) as
            | {
                ok?: boolean;
                loggedIn?: boolean;
                snapshot?: CapturedUnitSnapshot;
                error?: string;
              }
            | undefined;

          if (res?.loggedIn === false) {
            setSessionMissingOnPage(true);
            setSnapshot(null);
            setPageNotice(res.error ?? "Please sign in to PESU Academy.");
          } else if (res?.ok && res.snapshot) {
            setSessionMissingOnPage(false);
            setSnapshot(res.snapshot);
            setPageNotice(null);
            setJob((prev) =>
              prev?.status === "session_expired" ? null : prev
            );
          } else {
            setSessionMissingOnPage(false);
            setSnapshot(null);
            setPageNotice(
              res?.error ?? "Open a course Unit tab with a class table."
            );
          }
        } catch {
          setPageNotice(
            "Waiting for unit table or page reload. Reload the PESU tab once if needed."
          );
        }
      });
  };

  useEffect(() => {
    void chrome.storage.local
      .get([COLUMNS_STORAGE_KEY, JOB_STORAGE_KEY, SAVE_MODE_STORAGE_KEY])
      .then(async (stored) => {
        const status = await getDirectoryHandleStatus();
        setFolderStatus(status);

        const cols = stored[COLUMNS_STORAGE_KEY] as
          | MaterialColumn[]
          | undefined;
        const initialCols =
          Array.isArray(cols) && cols.length > 0
            ? sortSelectedColumns(cols)
            : (["Slides"] as MaterialColumn[]);
        setSelectedColumns(initialCols);

        const savedMode = stored[SAVE_MODE_STORAGE_KEY] as SaveMode | undefined;
        if (savedMode === "zip" || savedMode === "separate") {
          setSaveMode(savedMode);
        } else {
          setSaveMode(
            supportsDirectoryPicker && status.linked && status.granted
              ? "separate"
              : "zip"
          );
        }

        const savedJob = stored[JOB_STORAGE_KEY] as MergeJobState | undefined;
        if (savedJob) {
          setJob(savedJob);
        }
        inspectActiveTab(initialCols);
      });

    void chrome.runtime
      .sendMessage({
        type: "COURSEMERGE_GET_JOB_STATE",
      } satisfies RuntimeMessage)
      .then((res: { job?: MergeJobState | null } | undefined) => {
        if (res?.job) setJob(res.job);
      })
      .catch(() => {});

    const onMessage = (msg: RuntimeMessage) => {
      if (msg.type === "COURSEMERGE_JOB_UPDATED") {
        setJob(msg.job);
      }
    };

    const onStorage = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string
    ) => {
      if (area === "local" && changes[JOB_STORAGE_KEY]?.newValue) {
        setJob(changes[JOB_STORAGE_KEY].newValue as MergeJobState);
      }
    };

    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorage);

    return () => {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    };
  }, []);

  const toggleColumn = (col: MaterialColumn) => {
    setSelectedColumns((prev) => {
      const next = prev.includes(col)
        ? prev.length > 1
          ? prev.filter((c) => c !== col)
          : prev
        : sortSelectedColumns([...prev, col]);
      void chrome.storage.local.set({ [COLUMNS_STORAGE_KEY]: next });
      return next;
    });
  };

  const updateSaveMode = (mode: SaveMode) => {
    setSaveMode(mode);
    void chrome.storage.local.set({ [SAVE_MODE_STORAGE_KEY]: mode });
  };

  const handleStart = async () => {
    if (activeTabId == null || isRunning) return;
    setStarting(true);
    try {
      const res = (await chrome.runtime.sendMessage({
        type: "COURSEMERGE_START_FROM_POPUP",
        tabId: activeTabId,
        selectedColumns,
        saveMode,
      } satisfies RuntimeMessage)) as
        | { ok?: boolean; job?: MergeJobState; error?: string }
        | undefined;

      if (res?.job) {
        setJob(res.job);
      } else if (res?.error) {
        setPageNotice(res.error);
      }
    } finally {
      setStarting(false);
    }
  };

  const handleClear = async () => {
    await chrome.runtime.sendMessage({
      type: "COURSEMERGE_CLEAR_JOB_STATE",
    } satisfies RuntimeMessage);
    setJob(null);
  };

  const openFolderPickerTab = () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL("folder.html") });
  };

  const unlinkFolder = () => {
    void clearDirectoryHandle().then(() =>
      setFolderStatus({ linked: false, granted: false })
    );
  };

  const openLoginTab = () => {
    const targetUrl = job?.loginUrl ?? "https://www.pesuacademy.com/Academy/";
    void chrome.tabs.create({ url: targetUrl });
  };

  const isRunning = job?.status === "running";
  const isSessionExpired =
    job?.status === "session_expired" || sessionMissingOnPage;

  const progressPct =
    job && job.totalItems > 0
      ? Math.round((job.processedItems / job.totalItems) * 100)
      : 0;

  return (
    <div className="flex flex-col min-h-[460px] bg-[var(--cm-paper)] text-[var(--cm-ink)]">
      {/* Header */}
      <header className="flex items-center justify-between px-4 py-3 border-b border-[var(--cm-rule)] bg-white">
        <div className="flex items-center gap-2">
          <FileStack size={18} className="text-[var(--cm-accent)]" />
          <span className="font-semibold text-sm tracking-tight">
            CourseMerge
          </span>
        </div>
        <span className="text-xs text-[var(--cm-muted)]">
          PESU Unit Merger · v{chrome.runtime.getManifest().version}
        </span>
      </header>

      <main className="flex-1 p-4 space-y-4">
        {/* Session Expired Sign-in Prompt */}
        {isSessionExpired ? (
          <section
            role="alert"
            className="rounded-lg border border-red-300 bg-[var(--cm-error-bg)] p-3.5 space-y-2.5"
          >
            <div className="flex items-start gap-2 text-[var(--cm-error)]">
              <AlertTriangle size={16} className="shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-xs">
                  PESU Academy session expired
                </p>
                <p className="text-xs text-red-900/90 mt-0.5">
                  Fetching stopped because the portal requires sign-in. Log in
                  again, then re-run this unit.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={openLoginTab}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[var(--cm-error)] text-white text-xs font-medium cursor-pointer hover:bg-red-800"
              >
                <LogIn size={13} />
                <span>Sign in to PESU Academy</span>
              </button>
              {job ? (
                <button
                  type="button"
                  onClick={handleClear}
                  className="px-2.5 py-1.5 rounded border border-red-200 bg-white text-xs text-red-900 cursor-pointer hover:bg-red-50"
                >
                  Dismiss
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Active Unit Context */}
        <section className="rounded-lg border border-[var(--cm-rule)] bg-white p-3 space-y-2">
          {snapshot ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="cm-mono text-xs font-semibold text-[var(--cm-accent)]">
                  {snapshot.courseCode}
                </span>
                <span className="text-xs text-[var(--cm-muted)]">
                  {snapshot.classes.length} classes
                </span>
              </div>
              <p className="font-medium text-xs text-[var(--cm-ink)] truncate">
                {snapshot.courseTitle}
              </p>
              <p className="text-xs text-[var(--cm-ink-2)]">
                {snapshot.unitName}
              </p>
            </>
          ) : (
            <p className="text-xs text-[var(--cm-muted)]">
              {pageNotice ?? "Checking active tab..."}
            </p>
          )}
        </section>

        {/* Material Column Selection */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--cm-ink-2)]">
              Columns to include
            </span>
            <span className="text-[11px] text-[var(--cm-muted)]">
              Order: Slides, Notes, QB, QA, Assignments
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {MATERIAL_COLUMNS.map((col) => {
              const checked = selectedColumns.includes(col);
              return (
                <label
                  key={col}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs cursor-pointer select-none ${
                    checked
                      ? "bg-[var(--cm-accent-wash)] border-[var(--cm-accent)] text-[var(--cm-ink)] font-medium"
                      : "bg-white border-[var(--cm-rule)] text-[var(--cm-muted)]"
                  } ${isRunning ? "opacity-60 pointer-events-none" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isRunning}
                    onChange={() => toggleColumn(col)}
                    className="accent-[#3155F5]"
                  />
                  <span>{col}</span>
                </label>
              );
            })}
          </div>
        </section>

        {/* Save Mode (ZIP bundle avoids repeated Save As dialogs in Brave/Chrome) */}
        <section className="rounded-lg border border-[var(--cm-rule)] bg-white px-3 py-2 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--cm-ink-2)]">
              Save as
            </span>
            <div className="inline-flex rounded border border-[var(--cm-rule)] bg-[var(--cm-paper)] p-0.5 gap-0.5">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => updateSaveMode("zip")}
                className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  saveMode === "zip"
                    ? "bg-[var(--cm-accent)] text-white"
                    : "text-[var(--cm-ink-2)] hover:text-[var(--cm-ink)]"
                } ${isRunning ? "opacity-60 pointer-events-none" : ""}`}
              >
                ZIP bundle (1 Save)
              </button>
              <button
                type="button"
                disabled={isRunning}
                onClick={() => updateSaveMode("separate")}
                className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  saveMode === "separate"
                    ? "bg-[var(--cm-accent)] text-white"
                    : "text-[var(--cm-ink-2)] hover:text-[var(--cm-ink)]"
                } ${isRunning ? "opacity-60 pointer-events-none" : ""}`}
              >
                Separate files
              </button>
            </div>
          </div>

          {saveMode === "separate" && supportsDirectoryPicker ? (
            <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--cm-rule)]">
              {folderStatus.linked && folderStatus.granted ? (
                <>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <FolderCheck
                      size={14}
                      className="shrink-0 text-[var(--cm-success)]"
                    />
                    <span className="text-[11px] text-[var(--cm-ink)] truncate">
                      Folder: <strong>{folderStatus.name}</strong>
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={openFolderPickerTab}
                      className="text-[11px] text-[var(--cm-accent)] hover:underline cursor-pointer"
                    >
                      Change
                    </button>
                    <button
                      type="button"
                      onClick={unlinkFolder}
                      className="text-[11px] text-[var(--cm-muted)] hover:text-[var(--cm-ink)] cursor-pointer"
                    >
                      Unlink
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <FolderOpen
                      size={14}
                      className="shrink-0 text-[var(--cm-muted)]"
                    />
                    <span className="text-[11px] text-[var(--cm-muted)] truncate">
                      {folderStatus.linked
                        ? "Folder permission expired"
                        : "Link folder to skip Save As"}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={openFolderPickerTab}
                    className="shrink-0 px-2 py-0.5 rounded border border-[var(--cm-accent)] bg-[var(--cm-accent-wash)] text-[11px] font-medium text-[var(--cm-accent)] hover:bg-blue-100 cursor-pointer"
                  >
                    {folderStatus.linked ? "Re-grant" : "Link folder once"}
                  </button>
                </>
              )}
            </div>
          ) : (
            <p className="text-[10px] text-[var(--cm-muted)]">
              {saveMode === "zip"
                ? "Packs all PDFs, ppt/, and Combined PDF into 1 ZIP download."
                : "Downloads each file separately (browser may ask Save As per file)."}
            </p>
          )}
        </section>

        {/* Primary Trigger */}
        <button
          type="button"
          disabled={!snapshot || isRunning || starting}
          onClick={handleStart}
          className="cm-key-primary w-full py-2.5 px-4 rounded-md text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer"
        >
          {isRunning || starting ? (
            <>
              <Loader2 size={14} className="animate-spin" />
              <span>
                {job
                  ? `${job.phase === "merging" ? "Merging PDFs" : "Downloading"} (${job.processedItems}/${job.totalItems})`
                  : "Starting..."}
              </span>
            </>
          ) : (
            <span>Merge unit PDFs</span>
          )}
        </button>

        {/* Persistent Job Progress & Output Summary */}
        {job ? (
          <section className="rounded-lg border border-[var(--cm-rule)] bg-white p-3 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold truncate">
                  {job.courseCode} · {job.unitName}
                </p>
                <p className="text-[11px] text-[var(--cm-muted)]">
                  {job.status === "running"
                    ? `Phase: ${job.phase} (${job.processedItems}/${job.totalItems})`
                    : job.status === "completed"
                      ? `Completed · ${job.outputs.combinedPageCount} merged pages, ${job.outputs.bookmarkCount} bookmarks`
                      : job.status === "session_expired"
                        ? "Halted · Sign-in required"
                        : job.errorMessage ?? "Stopped"}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const summary = [
                      `status=${job.status} phase=${job.phase} course=${job.courseCode} unit=${job.unitName}`,
                      snapshot?.unitTabsDebug
                        ? `detectedUnit=${snapshot.unitName} ${snapshot.unitTabsDebug}`
                        : "",
                      job.errorMessage ? `error=${job.errorMessage}` : "",
                      job.outputs.debugSample
                        ? `debug=${job.outputs.debugSample}`
                        : "",
                      job.outputs.skipped.length > 0
                        ? `skipped=${JSON.stringify(job.outputs.skipped.slice(0, 5))}`
                        : `items=${JSON.stringify(
                            job.classes.slice(0, 4).map((c) => ({
                              class: c.classTitle,
                              items: c.items.map((i) => ({
                                col: i.column,
                                st: i.status,
                                reason: i.reason,
                              })),
                            }))
                          )}`,
                    ]
                      .filter(Boolean)
                      .join("\n");
                    void navigator.clipboard.writeText(summary).then(() => {
                      setCopiedDebug(true);
                      window.setTimeout(() => setCopiedDebug(false), 1800);
                    });
                  }}
                  title="Copy diagnostic info"
                  className="px-2 py-1 rounded border border-[var(--cm-rule)] bg-white text-[11px] font-medium text-[var(--cm-ink-2)] hover:text-[var(--cm-ink)] cursor-pointer"
                >
                  {copiedDebug ? "Copied" : "Copy debug"}
                </button>
                <button
                  type="button"
                  onClick={handleClear}
                  title="Clear job status"
                  className="p-1.5 rounded border border-[var(--cm-rule)] text-[var(--cm-muted)] hover:text-[var(--cm-ink)] cursor-pointer"
                >
                  <RotateCcw size={13} />
                </button>
              </div>
            </div>

            {/* Progress bar */}
            <div className="h-1.5 w-full rounded-full bg-[var(--cm-paper-2)] overflow-hidden">
              <div
                className="h-full bg-[var(--cm-accent)] transition-[width] duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            {/* Error banner with quick recovery when Save As canceled */}
            {job.status === "error" && job.errorMessage ? (
              <div className="rounded border border-red-200 bg-red-50 p-2.5 text-[11px] text-red-900 space-y-2">
                <p>{job.errorMessage}</p>
                {job.errorMessage.includes("USER_CANCELED") ? (
                  <div className="flex flex-wrap gap-1.5">
                    {saveMode !== "zip" ? (
                      <button
                        type="button"
                        onClick={() => updateSaveMode("zip")}
                        className="px-2.5 py-1 rounded bg-[var(--cm-accent)] text-white text-[11px] font-medium cursor-pointer hover:bg-[var(--cm-accent-deep)]"
                      >
                        Switch to ZIP bundle (1 Save)
                      </button>
                    ) : null}
                    {supportsDirectoryPicker ? (
                      <button
                        type="button"
                        onClick={openFolderPickerTab}
                        className="px-2.5 py-1 rounded border border-[var(--cm-accent)] bg-white text-[var(--cm-accent)] text-[11px] font-medium cursor-pointer hover:bg-blue-50"
                      >
                        Link save folder once
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Output summary */}
            {job.status === "completed" ? (
              <div className="rounded bg-[var(--cm-graphite)] text-[var(--cm-graphite-ink)] p-2.5 space-y-1.5 text-xs">
                {job.outputs.zipArchivePath ? (
                  <div className="flex items-start gap-2">
                    <FolderOutput
                      size={14}
                      className="shrink-0 text-[#86a0ff] mt-0.5"
                    />
                    <span className="cm-mono text-[11px] break-all">
                      {job.outputs.zipArchivePath}
                    </span>
                  </div>
                ) : job.outputs.combinedPdfPath ? (
                  <div className="flex items-start gap-2">
                    <FolderOutput
                      size={14}
                      className="shrink-0 text-[#86a0ff] mt-0.5"
                    />
                    <span className="cm-mono text-[11px] break-all">
                      {job.outputs.combinedPdfPath}
                    </span>
                  </div>
                ) : (
                  <p className="text-[11px] text-amber-300">
                    No mergeable PDFs found in this unit.
                  </p>
                )}
                <div className="flex flex-wrap gap-3 text-[11px] text-slate-300 pt-1 border-t border-white/10">
                  <span>
                    PDFs saved: {job.outputs.individualPdfPaths.length}
                  </span>
                  <span>PPT/PPTX in ppt/: {job.outputs.pptPaths.length}</span>
                  <span>Skipped: {job.outputs.skipped.length}</span>
                </div>
              </div>
            ) : null}

            {/* Per-class items in original displayed order */}
            <div className="max-h-48 overflow-y-auto divide-y divide-[var(--cm-rule)] border-t border-[var(--cm-rule)]">
              {job.classes.map((cls) => (
                <div key={cls.classIndex} className="py-2 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--cm-ink)] truncate">
                      {cls.classTitle}
                    </span>
                    {cls.firstMergedPageNumber ? (
                      <span className="cm-mono text-[10px] text-[var(--cm-accent)] shrink-0">
                        p.{cls.firstMergedPageNumber}
                      </span>
                    ) : null}
                  </div>
                  {cls.items.length === 0 ? (
                    <p className="text-[11px] text-[var(--cm-muted)]">
                      No items in selected columns
                    </p>
                  ) : (
                    cls.items.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 text-[11px] pl-1"
                      >
                        <span className="text-[var(--cm-ink-2)] truncate">
                          {item.column}
                        </span>
                        <span className="inline-flex items-center gap-1 shrink-0">
                          {item.status === "merged_pdf" ? (
                            <>
                              <CheckCircle2
                                size={12}
                                className="text-[var(--cm-success)]"
                              />
                              <span className="text-[var(--cm-success)]">
                                PDF
                              </span>
                            </>
                          ) : item.status === "saved_ppt" ? (
                            <>
                              <Presentation
                                size={12}
                                className="text-[var(--cm-accent)]"
                              />
                              <span className="text-[var(--cm-accent)]">
                                ppt/
                              </span>
                            </>
                          ) : item.status === "skipped" ? (
                            <>
                              <XCircle
                                size={12}
                                className="text-[var(--cm-error)]"
                              />
                              <span
                                className="text-[var(--cm-error)]"
                                title={item.reason}
                              >
                                Skipped
                              </span>
                            </>
                          ) : item.status === "session_expired" ? (
                            <span className="text-[var(--cm-error)]">
                              Sign in
                            </span>
                          ) : item.status === "fetching" ? (
                            <span className="text-[var(--cm-accent)]">
                              Fetching…
                            </span>
                          ) : (
                            <>
                              <FileText
                                size={11}
                                className="text-[var(--cm-muted)]"
                              />
                              <span className="text-[var(--cm-muted)]">
                                Queued
                              </span>
                            </>
                          )}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              ))}
            </div>

            {/* Skipped item details */}
            {job.outputs.skipped.length > 0 ? (
              <div className="rounded border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-900 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold">
                    Skipped files ({job.outputs.skipped.length})
                  </p>
                  {job.outputs.debugSample ? (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(job.outputs.debugSample ?? "")
                          .then(() => {
                            setCopiedDebug(true);
                            window.setTimeout(() => setCopiedDebug(false), 1800);
                          });
                      }}
                      className="px-2 py-0.5 rounded border border-amber-300 bg-white text-[10px] font-medium text-amber-900 hover:bg-amber-100 cursor-pointer"
                    >
                      {copiedDebug ? "Copied debug" : "Copy debug info"}
                    </button>
                  ) : null}
                </div>
                {job.outputs.skipped.map((sk, idx) => (
                  <p key={`${sk.classTitle}-${idx}`} className="truncate">
                    {sk.classTitle} ({sk.column}): {sk.reason}
                  </p>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
      </main>
    </div>
  );
}

export default App;
