import { runUnitMergeJob } from "@/background/jobRunner";
import { saveBytesViaOffscreenBlob } from "@/background/offscreenBridge";
import type {
  CapturedUnitSnapshot,
  MergeJobState,
  RuntimeMessage,
} from "@/shared/types";

const JOB_STORAGE_KEY = "coursemerge_active_job";

let activeJobPromise: Promise<MergeJobState> | null = null;
let cachedState: MergeJobState | null = null;

async function persistAndBroadcast(
  state: MergeJobState,
  sourceTabId?: number
): Promise<void> {
  cachedState = state;
  await chrome.storage.local.set({ [JOB_STORAGE_KEY]: state });

  // Notify popup (if open)
  void chrome.runtime
    .sendMessage({
      type: "COURSEMERGE_JOB_UPDATED",
      job: state,
    } satisfies RuntimeMessage)
    .catch(() => {});

  // Notify origin tab (if still open) so injected page button/banner stays in sync
  if (typeof sourceTabId === "number") {
    void chrome.tabs
      .sendMessage(sourceTabId, {
        type: "COURSEMERGE_JOB_UPDATED",
        job: state,
      } satisfies RuntimeMessage)
      .catch(() => {});
  }
}

async function getStoredJobState(): Promise<MergeJobState | null> {
  if (!cachedState) {
    const stored = await chrome.storage.local.get(JOB_STORAGE_KEY);
    cachedState = (stored[JOB_STORAGE_KEY] as MergeJobState | undefined) ?? null;
  }

  // Recover cleanly if service worker restarted or extension reloaded mid-run
  if (cachedState?.status === "running" && !activeJobPromise) {
    cachedState = {
      ...cachedState,
      status: "error",
      phase: "halted",
      finishedAt: Date.now(),
      errorMessage:
        "Background run was interrupted before finishing. You can re-run this unit.",
    };
    await chrome.storage.local.set({ [JOB_STORAGE_KEY]: cachedState });
  }

  return cachedState;
}

async function readMainWorldContext(tabId?: number): Promise<{
  documentBaseUrl?: string;
  handlerSource?: string;
  menuId?: string;
  subType?: string;
  secondaryHandlers?: string;
  secondaryHandlerMap?: Record<string, string>;
}> {
  if (typeof tabId !== "number" || !chrome.scripting?.executeScript) {
    return {};
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        const w = window as unknown as Record<string, unknown>;
        const fn = w.handleclasscoursecontentunit;
        const secondaryNames = [
          "loadIframe",
          "downloadcoursedoc",
          "downloadslide",
          "loadCourseContent",
          "openDocument",
        ];
        const secondaryHandlerMap: Record<string, string> = {};
        const secondary = secondaryNames
          .map((name) => {
            const f = w[name];
            if (typeof f === "function") {
              const src = f.toString();
              secondaryHandlerMap[name] = src;
              return `${name}: ${src}`;
            }
            return "";
          })
          .filter(Boolean)
          .join("\n");

        const subTypeEl = document.getElementById(
          "subType"
        ) as HTMLInputElement | null;
        const menuIdEl = document.getElementById(
          "menuId"
        ) as HTMLInputElement | null;
        const activeMenuTab = document.querySelector(
          "[id^='menuTab_'].active, li.active[id^='menuTab_']"
        );
        const menuTabIdMatch = /menuTab_(\d+)/.exec(activeMenuTab?.id ?? "");

        const resolvedMenuId =
          w.menuId != null
            ? String(w.menuId)
            : menuIdEl?.value || menuTabIdMatch?.[1] || undefined;

        return {
          documentBaseUrl: document.baseURI,
          handlerSource: typeof fn === "function" ? fn.toString() : undefined,
          menuId: resolvedMenuId,
          subType: subTypeEl?.value ?? "",
          secondaryHandlers: secondary || undefined,
          secondaryHandlerMap,
        };
      },
    });
    return results?.[0]?.result ?? {};
  } catch {
    return {};
  }
}

async function fetchWithTabFallback(
  url: string,
  init: RequestInit | undefined,
  portalOrigin: string,
  sourceTabId?: number
): Promise<Response> {
  const targetUrl = new URL(url);
  const canUseTab =
    typeof sourceTabId === "number" &&
    targetUrl.protocol === "https:" &&
    (targetUrl.hostname === "pesuacademy.com" ||
      targetUrl.hostname.endsWith(".pesuacademy.com"));

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    if (!canUseTab || init?.signal?.aborted) throw err;
    return fetchFromTab(sourceTabId, url, init);
  }

  const deniedByPortal = targetUrl.origin === portalOrigin &&
    new URL(response.url || url).origin === portalOrigin &&
    (response.status === 401 || response.status === 403);
  if (!canUseTab || !deniedByPortal || init?.signal?.aborted) return response;

  // An extension request may fail to carry the same session as the portal tab.
  // Retry the same URL once through the open tab with its existing credentials.
  try {
    return await fetchFromTab(sourceTabId, url, init);
  } catch {
    init?.signal?.throwIfAborted();
    return response;
  }
}

async function fetchFromTab(
  tabId: number,
  url: string,
  init?: RequestInit
): Promise<Response> {
  init?.signal?.throwIfAborted();
  const res = (await chrome.tabs.sendMessage(tabId, {
    type: "COURSEMERGE_TAB_FETCH",
    url,
    method: init?.method,
    body: typeof init?.body === "string" ? init.body : undefined,
    headers: init?.headers as Record<string, string> | undefined,
  } satisfies RuntimeMessage)) as
    | {
        ok?: boolean;
        status?: number;
        url?: string;
        contentType?: string | null;
        contentDisposition?: string | null;
        bytesBase64?: string;
        error?: string;
      }
    | undefined;

  init?.signal?.throwIfAborted();
  if (!res?.ok || res.bytesBase64 == null) {
    throw new Error(res?.error ?? "PESU tab could not fetch the file");
  }

  const binary = atob(res.bytesBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const headers = new Headers();
  if (res.contentType) headers.set("content-type", res.contentType);
  if (res.contentDisposition) {
    headers.set("content-disposition", res.contentDisposition);
  }

  const status = res.status ?? 200;
  const response = new Response([204, 205, 304].includes(status) ? null : bytes, {
    status,
    headers,
  });
  if (res.url) {
    Object.defineProperty(response, "url", { value: res.url });
  }
  return response;
}

async function startUnifiedJob(
  snapshot: CapturedUnitSnapshot,
  sourceTabId?: number
): Promise<MergeJobState> {
  const existing = await getStoredJobState();
  if (existing?.status === "running" && activeJobPromise) {
    return existing;
  }

  if (typeof sourceTabId === "number") {
    const ctx = await readMainWorldContext(sourceTabId);
    if (!snapshot.handlerSource && ctx.handlerSource) {
      snapshot.handlerSource = ctx.handlerSource;
    }
    snapshot.pageContext = {
      documentBaseUrl: ctx.documentBaseUrl ?? snapshot.pageUrl,
      menuId: ctx.menuId,
      subType: ctx.subType,
      secondaryHandlers: ctx.secondaryHandlers,
      secondaryHandlerMap: ctx.secondaryHandlerMap,
    };
  }

  // Context capture can overlap when two entry points start a run together.
  if (activeJobPromise) return cachedState ?? activeJobPromise;

  activeJobPromise = runUnitMergeJob(snapshot, {
    fetchImpl: (url, init) => fetchWithTabFallback(url, init, snapshot.origin, sourceTabId),
    saveFile: saveBytesViaOffscreenBlob,
    onStateChange: (state) => persistAndBroadcast(state, sourceTabId),
  }).finally(() => {
    activeJobPromise = null;
  });

  // Wait only briefly so the initial "running" state is persisted and returned immediately
  const initial = await getStoredJobState();
  return initial ?? activeJobPromise;
}

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse) => {
    if (message.type === "COURSEMERGE_START_RUN") {
      const tabId = sender.tab?.id;
      void (async () => {
        if (!message.snapshot.saveMode) {
          const stored = await chrome.storage.local
            .get("coursemerge_save_mode")
            .catch(() => ({}) as Record<string, unknown>);
          const mode = stored["coursemerge_save_mode"];
          message.snapshot.saveMode =
            mode === "separate" || mode === "zip" ? mode : "zip";
        }
        return startUnifiedJob(message.snapshot, tabId);
      })()
        .then((job) => sendResponse({ ok: true, job }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    if (message.type === "COURSEMERGE_START_FROM_POPUP") {
      void (async () => {
        const current = await getStoredJobState();
        if (current?.status === "running" && activeJobPromise) {
          sendResponse({ ok: true, job: current });
          return;
        }

        const inspected = (await chrome.tabs.sendMessage(message.tabId, {
          type: "COURSEMERGE_INSPECT_PAGE",
          selectedColumns: message.selectedColumns,
        } satisfies RuntimeMessage)) as
          | { ok?: boolean; snapshot?: CapturedUnitSnapshot; error?: string }
          | undefined;

        if (!inspected?.ok || !inspected.snapshot) {
          sendResponse({
            ok: false,
            error:
              inspected?.error ??
              "Open a PESU Academy course unit table to start merging.",
          });
          return;
        }

        inspected.snapshot.saveMode = message.saveMode ?? "zip";
        const job = await startUnifiedJob(inspected.snapshot, message.tabId);
        sendResponse({ ok: true, job });
      })().catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return true;
    }

    if (message.type === "COURSEMERGE_GET_JOB_STATE") {
      void getStoredJobState()
        .then((job) => sendResponse({ ok: true, job }))
        .catch(() => sendResponse({ ok: true, job: null }));
      return true;
    }

    if (message.type === "COURSEMERGE_CLEAR_JOB_STATE") {
      if (activeJobPromise) {
        sendResponse({ ok: false, error: "A run is still in progress." });
        return false;
      }
      cachedState = null;
      void chrome.storage.local
        .remove(JOB_STORAGE_KEY)
        .then(() => sendResponse({ ok: true }));
      return true;
    }

    return false;
  }
);
