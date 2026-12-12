import {
  extractUnitSnapshotFromDocument,
  findUnitTable,
  sortSelectedColumns,
} from "@/content/pesuDom";
import type {
  MaterialColumn,
  MergeJobState,
  RuntimeMessage,
} from "@/shared/types";

const COLUMNS_STORAGE_KEY = "coursemerge_selected_columns";
const TRIGGER_ATTR = "data-coursemerge-bar";

let currentJob: MergeJobState | null = null;
let lastRenderedSignature = "";
let injectTimer: number | null = null;
let isMutatingOwnBar = false;

async function getPreferredColumns(): Promise<MaterialColumn[]> {
  try {
    const stored = await chrome.storage.local.get(COLUMNS_STORAGE_KEY);
    const cols = stored[COLUMNS_STORAGE_KEY] as MaterialColumn[] | undefined;
    if (Array.isArray(cols) && cols.length > 0) {
      return sortSelectedColumns(cols);
    }
  } catch {
    // Ignore storage read failure and fall back to default
  }
  return ["Slides"];
}

function ensureStyles() {
  if (document.getElementById("coursemerge-injected-styles")) return;
  const style = document.createElement("style");
  style.id = "coursemerge-injected-styles";
  style.textContent = `
    [${TRIGGER_ATTR}] {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      margin: 8px 0 12px;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .coursemerge-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 36px;
      padding: 0 14px;
      border: 1px solid #243fc2;
      border-radius: 6px;
      background: #3155f5;
      color: #f8faff;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 2px 0 #1f36a8;
    }
    .coursemerge-btn:hover { background: #2648e0; }
    .coursemerge-btn:active { transform: translateY(1px); }
    .coursemerge-btn:disabled { opacity: 0.65; cursor: wait; }
    .coursemerge-status {
      font-size: 13px;
      color: #1f2937;
    }
    .coursemerge-alert {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border: 1px solid #dc2626;
      border-radius: 6px;
      background: #fef2f2;
      color: #991b1b;
      font-size: 13px;
    }
    .coursemerge-alert[hidden] {
      display: none !important;
    }
    .coursemerge-alert a {
      color: #991b1b;
      font-weight: 600;
      text-decoration: underline;
    }
  `;
  document.head.appendChild(style);
}

function renderInjectedBarState() {
  const bar = document.querySelector(`[${TRIGGER_ATTR}]`);
  if (!bar) return;

  let nextDisabled = false;
  let nextLabel = "Merge Unit PDFs";
  let nextStatus = "";
  let nextAlertHidden = true;

  if (currentJob?.status === "running") {
    nextDisabled = true;
    nextLabel = `Merging (${currentJob.processedItems}/${currentJob.totalItems})`;
    nextStatus = currentJob.unitName;
  } else if (currentJob?.status === "session_expired") {
    nextAlertHidden = false;
  } else if (currentJob?.status === "completed") {
    const pdfCount = currentJob.outputs.individualPdfPaths.length;
    const pptCount = currentJob.outputs.pptPaths.length;
    nextStatus = `Saved ${pdfCount} PDF${pdfCount === 1 ? "" : "s"}${
      pptCount > 0 ? `, ${pptCount} PPT` : ""
    }`;
  }

  const sig = `${nextDisabled}|${nextLabel}|${nextStatus}|${nextAlertHidden}`;
  if (sig === lastRenderedSignature) return;
  lastRenderedSignature = sig;

  const btn = bar.querySelector<HTMLButtonElement>("button.coursemerge-btn");
  const statusEl = bar.querySelector<HTMLSpanElement>(".coursemerge-status");
  const alertEl = bar.querySelector<HTMLDivElement>(".coursemerge-alert");
  if (!btn || !statusEl || !alertEl) return;

  isMutatingOwnBar = true;
  try {
    if (btn.disabled !== nextDisabled) btn.disabled = nextDisabled;
    if (btn.textContent !== nextLabel) btn.textContent = nextLabel;
    if (statusEl.textContent !== nextStatus) statusEl.textContent = nextStatus;
    if (alertEl.hidden !== nextAlertHidden) alertEl.hidden = nextAlertHidden;
  } finally {
    isMutatingOwnBar = false;
  }
}

function isDocumentLoginScreen(doc: Document, pageUrl: string): boolean {
  const lowerUrl = pageUrl.toLowerCase();
  if (
    lowerUrl.includes("/login") ||
    lowerUrl.includes("j_spring_security") ||
    lowerUrl.includes("sessionexpired")
  ) {
    return true;
  }

  if (findUnitTable(doc)) {
    return false;
  }

  // Lightweight check without :has() or getComputedStyle reflows
  const springForm = doc.querySelector(
    'form[action*="j_spring_security"], input[name="j_username"]'
  );
  return Boolean(springForm);
}

function injectMergeButtonIfUnitVisible() {
  const existingBar = document.querySelector(`[${TRIGGER_ATTR}]`);
  if (existingBar?.isConnected) {
    return;
  }

  const table = findUnitTable(document);
  if (!table || !table.querySelector("tbody tr td")) return;
  if (isDocumentLoginScreen(document, window.location.href)) return;

  isMutatingOwnBar = true;
  try {
    ensureStyles();

    const bar = document.createElement("div");
    bar.setAttribute(TRIGGER_ATTR, "true");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "coursemerge-btn";
    btn.textContent = "Merge Unit PDFs";

    const statusEl = document.createElement("span");
    statusEl.className = "coursemerge-status";

    const alertEl = document.createElement("div");
    alertEl.className = "coursemerge-alert";
    alertEl.hidden = true;
    alertEl.innerHTML = `<span>PESU session expired.</span> <a href="${window.location.origin}/Academy/">Sign in again</a>`;

    btn.addEventListener("click", () => {
      void (async () => {
        const selectedColumns = await getPreferredColumns();
        const snapshot = extractUnitSnapshotFromDocument(
          document,
          window.location.href,
          selectedColumns
        );
        if (!snapshot || snapshot.classes.length === 0) {
          statusEl.textContent = "No unit classes found on this tab.";
          return;
        }

        btn.disabled = true;
        btn.textContent = "Starting...";

        const res = (await chrome.runtime.sendMessage({
          type: "COURSEMERGE_START_RUN",
          snapshot,
        } satisfies RuntimeMessage)) as
          | { ok?: boolean; job?: MergeJobState; error?: string }
          | undefined;

        if (res?.job) {
          currentJob = res.job;
          renderInjectedBarState();
        } else if (res?.error) {
          btn.disabled = false;
          btn.textContent = "Merge Unit PDFs";
          statusEl.textContent = res.error;
        }
      })();
    });

    bar.append(btn, statusEl, alertEl);
    table.parentElement?.insertBefore(bar, table);
    lastRenderedSignature = "";
    renderInjectedBarState();
  } finally {
    isMutatingOwnBar = false;
  }
}

function scheduleInjectCheck() {
  if (isMutatingOwnBar) return;
  if (injectTimer !== null) {
    window.clearTimeout(injectTimer);
  }
  injectTimer = window.setTimeout(() => {
    injectTimer = null;
    injectMergeButtonIfUnitVisible();
  }, 250);
}

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type === "COURSEMERGE_INSPECT_PAGE") {
      if (isDocumentLoginScreen(document, window.location.href)) {
        sendResponse({
          ok: false,
          loggedIn: false,
          error: "PESU Academy session expired. Please sign in first.",
        });
        return false;
      }

      const cols = sortSelectedColumns(message.selectedColumns ?? ["Slides"]);
      const snapshot = extractUnitSnapshotFromDocument(
        document,
        window.location.href,
        cols
      );

      if (!snapshot) {
        sendResponse({
          ok: false,
          loggedIn: true,
          error: "Open a course Unit tab with a class table to merge files.",
        });
        return false;
      }

      sendResponse({ ok: true, loggedIn: true, snapshot });
      return false;
    }

    if (message.type === "COURSEMERGE_JOB_UPDATED") {
      currentJob = message.job;
      renderInjectedBarState();
      return false;
    }

    if (message.type === "COURSEMERGE_TAB_FETCH") {
      void (async () => {
        const res = await fetch(message.url, {
          method: message.method ?? "GET",
          body: message.body,
          headers: message.headers,
          credentials: "include",
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const chunkSize = 0x8000;
        const parts: string[] = [];
        for (let i = 0; i < bytes.length; i += chunkSize) {
          parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
        }
        sendResponse({
          ok: true,
          status: res.status,
          url: res.url,
          contentType: res.headers.get("content-type"),
          contentDisposition: res.headers.get("content-disposition"),
          bytesBase64: btoa(parts.join("")),
        });
      })().catch((err) => {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return true;
    }

    return false;
  }
);

void chrome.runtime
  .sendMessage({ type: "COURSEMERGE_GET_JOB_STATE" } satisfies RuntimeMessage)
  .then((res: { job?: MergeJobState | null } | undefined) => {
    if (res?.job) currentJob = res.job;
    scheduleInjectCheck();
  })
  .catch(() => {
    scheduleInjectCheck();
  });

const observer = new MutationObserver((mutations) => {
  if (isMutatingOwnBar) return;
  const onlyOwnBar = mutations.every((m) => {
    const el = m.target instanceof Element ? m.target : m.target.parentElement;
    return Boolean(el?.closest?.(`[${TRIGGER_ATTR}]`));
  });
  if (onlyOwnBar) return;
  scheduleInjectCheck();
});

if (document.body) {
  observer.observe(document.body, { childList: true, subtree: true });
}
