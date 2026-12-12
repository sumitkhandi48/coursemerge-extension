import { redactUrlForDebug } from "@/shared/debugRedactor";
import { classifyResponseBytes } from "@/shared/fileClassifier";
import {
  extractCourseShellFollowUp,
  inspectDetailHtml,
  orderDetailLinks,
  unwrapViewerUrl,
  type DiscoveredFileLink,
} from "@/shared/htmlDetailParser";
import type { CapturedMaterialRef, MaterialColumn } from "@/shared/types";

const COLUMN_TYPE_IDS: Record<MaterialColumn, string> = {
  Slides: "2",
  Notes: "3",
  Assignments: "5",
  QB: "6",
  QA: "7",
};

export interface ResolvedDocument {
  kind: "pdf" | "ppt" | "pptx";
  extension: ".pdf" | ".ppt" | ".pptx";
  mimeType: string;
  title: string;
  bytes: Uint8Array;
}

export type DiscoveryStage =
  | "resolved"
  | "empty_slides_view"
  | "unresolved_handler"
  | "file_fetch_failed"
  | "session_expired";

export interface MaterialResolutionOutcome {
  documents: ResolvedDocument[];
  stage: DiscoveryStage;
  candidateCount: number;
  skippedReason?: string;
  sessionExpired?: boolean;
  debugInfo?: string;
}

export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export interface PageContextHints {
  documentBaseUrl?: string;
  menuId?: string;
  subType?: string;
  secondaryHandlers?: string;
  secondaryHandlerMap?: Record<string, string>;
}

export function parseHandlerRequestFromSource(
  fnSource: string,
  args: string[],
  baseUrl: string,
  pageContext?: PageContextHints
): { url: string; method: "GET" | "POST"; body?: string } | null {
  const sigMatch = /\(([^)]*)\)/.exec(fnSource);
  if (!sigMatch) return null;
  const paramNames = sigMatch[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  const paramValues = new Map<string, string>();
  paramNames.forEach((name, idx) => {
    if (args[idx] !== undefined) {
      paramValues.set(name, args[idx]);
    }
  });

  // PESU builds a relative path in a local variable before passing it to window.open.
  const splitDownloadPath = /\b(?:var|let|const)\s+(?<local>[\w$]+)\s*=\s*['"](?<directory>referenceMeterials)['"]\s*;[\s\S]*?\b\k<local>\s*=\s*\k<local>\s*\+\s*['"](?<suffix>\/downloadcoursedoc\/)['"]\s*\+\s*(?<argument>[\w$]+)\s*[,;]\s*window\.open\s*\(\s*\k<local>\s*[,)]/i.exec(fnSource)?.groups;
  if (splitDownloadPath) {
    const { directory, suffix, argument } = splitDownloadPath;
    const documentId = paramValues.get(argument);
    if (!documentId) return null;
    const path = `${directory}${suffix}${encodeURIComponent(documentId)}`;
    return {
      url: new URL(path, pageContext?.documentBaseUrl ?? baseUrl).href,
      method: "GET",
    };
  }

  // 1. Direct URL concatenation like url + param or "/Academy/s/referenceMeterials/downloadslide/" + id
  const concatMatch =
    /['"]((?:https?:\/\/|\/)?[^'"]*(?:download|referenceMeterials|studentProfilePESUAdmin)[^'"]*)['"]\s*\+\s*([a-zA-Z0-9_$]+)/i.exec(
      fnSource
    );
  if (concatMatch) {
    const prefix = concatMatch[1];
    const varName = concatMatch[2];
    const val = paramValues.get(varName);
    if (val) {
      // PESU downloadcoursedoc/downloadslide paths live under /Academy/a/referenceMeterials/ or /Academy/s/referenceMeterials/
      const normalizedPrefix =
        /^\/?(?:downloadcoursedoc|downloadslidecoursedoc|downloadslide)\/?$/i.test(
          prefix
        )
          ? `/Academy/a/referenceMeterials/${prefix.replace(/^\/+/, "")}`
          : prefix;
      const joined = new URL(
        `${normalizedPrefix}${encodeURIComponent(val)}`,
        baseUrl
      ).toString();
      return { url: joined, method: "GET" };
    }
  }

  // 2. PESU doAjaxCall("studentProfilePESUAdmin", "GET", o, ...) or $.ajax({ url, type, data })
  const doAjaxMatch = /doAjaxCall\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/i.exec(
    fnSource
  );
  const urlMatch =
    doAjaxMatch?.[1] ??
    (/url\s*:\s*['"]([^'"]+)['"]/i.exec(fnSource)?.[1] ??
      /\$\.(?:get|post|ajax)\(\s*['"]([^'"]+)['"]/i.exec(fnSource)?.[1]);

  if (!urlMatch) return null;

  const endpoint = new URL(
    urlMatch.startsWith("http") || urlMatch.startsWith("/")
      ? urlMatch
      : `/Academy/s/${urlMatch}`,
    baseUrl
  ).toString();

  const isPost = doAjaxMatch
    ? doAjaxMatch[2].toUpperCase() === "POST"
    : /type\s*:\s*['"]post['"]|method\s*:\s*['"]post['"]|\$\.post\s*\(/i.test(
        fnSource
      );
  const method: "GET" | "POST" = isPost ? "POST" : "GET";

  const dataMatch =
    /(?:data\s*:|var\s+[a-zA-Z0-9_$]+\s*=)\s*\{([\s\S]*?)\}/i.exec(fnSource);
  if (!dataMatch) {
    return { url: endpoint, method };
  }

  const params = new URLSearchParams();
  const bodyText = dataMatch[1];
  for (const entry of bodyText.matchAll(
    /['"]?([a-zA-Z0-9_]+)['"]?\s*:\s*([^,\n}]+)/g
  )) {
    const key = entry[1].trim();
    const rawVal = entry[2].trim();
    const quoted = /^['"]([^'"]*)['"]$/.exec(rawVal);
    if (quoted) {
      params.set(key, quoted[1]);
    } else if (/^\d+$/.test(rawVal)) {
      params.set(key, rawVal);
    } else if (paramValues.has(rawVal)) {
      params.set(key, paramValues.get(rawVal)!);
    } else if (key === "menuId" && pageContext?.menuId !== undefined) {
      params.set(key, pageContext.menuId);
    } else if (key === "subType" && pageContext?.subType !== undefined) {
      params.set(key, pageContext.subType);
    }
  }

  if ([...params.keys()].length === 0) return null;

  if (method === "POST") {
    return { url: endpoint, method, body: params.toString() };
  }
  const sep = endpoint.includes("?") ? "&" : "?";
  return { url: `${endpoint}${sep}${params.toString()}`, method: "GET" };
}

function buildOnclickFallbackRequest(
  material: CapturedMaterialRef,
  origin: string,
  handlerSource?: string,
  pageContext?: PageContextHints
): { url: string; method: "GET" | "POST"; body?: string } | null {
  const { rawOnclick, args } = material.action;
  if (!rawOnclick || !args || args.length === 0) return null;

  const baseUrl = `${origin}/Academy/s/studentProfilePESUAdmin`;
  if (handlerSource) {
    const parsed = parseHandlerRequestFromSource(
      handlerSource,
      args,
      baseUrl,
      pageContext
    );
    if (parsed) return parsed;
  }

  // Fallback mapping for PESU Academy: handleclasscoursecontentunit(courseunitid, subjectid, coursecontentid, classNo, type, event)
  if (/handleclasscoursecontentunit|coursecontent/i.test(rawOnclick) && args.length >= 4) {
    const [courseunitid, subjectid, coursecontentid, classNo, typeId] = args;
    const params = new URLSearchParams({
      controllerMode: "6403",
      actionType: "44",
      courseunitid: courseunitid ?? "",
      subjectid: subjectid ?? "",
      coursecontentid: coursecontentid ?? "",
      classNo: classNo ?? "",
      type: typeId ?? "2",
      subType: pageContext?.subType ?? "",
    });
    if (pageContext?.menuId) {
      params.set("menuId", pageContext.menuId);
    }
    return {
      url: `${origin}/Academy/s/studentProfilePESUAdmin?${params.toString()}`,
      method: "GET",
    };
  }

  return null;
}

async function fetchBinary(
  url: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
  portalOrigin: string,
  options?: { method?: "GET" | "POST"; body?: string; isAjax?: boolean }
) {
  signal.throwIfAborted();
  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timeoutId = setTimeout(() => timeoutController.abort(), 15000);

  const runFetch = async (credentials: RequestCredentials) => {
    const headers: Record<string, string> = {};
    if (options?.isAjax) {
      headers["X-Requested-With"] = "XMLHttpRequest";
    }
    if (options?.method === "POST" && options.body) {
      headers["Content-Type"] =
        "application/x-www-form-urlencoded; charset=UTF-8";
    }

    return fetchImpl(url, {
      method: options?.method ?? "GET",
      body: options?.body,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      credentials,
      redirect: "follow",
      signal: timeoutController.signal,
    });
  };

  try {
    let response: Response;
    try {
      response = await runFetch("include");
    } catch (firstErr) {
      // Signed CDN redirects (e.g. files.pesuacademy.com) may reject credentialed CORS fetches
      if (
        new URL(url).origin !== portalOrigin &&
        !options?.isAjax &&
        !timeoutController.signal.aborted
      ) {
        response = await runFetch("omit");
      } else {
        throw firstErr;
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const classified = classifyResponseBytes({
      bytes,
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentDisposition: response.headers.get("content-disposition"),
      finalUrl: response.url || url,
      portalOrigin,
      isCourseRequest: options?.isAjax,
    });

    return { response, bytes, classified };
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener("abort", onParentAbort);
  }
}

function isCourseRequest(url: string): boolean {
  return new URL(url).pathname === "/Academy/s/studentProfilePESUAdmin";
}

export async function resolveMaterialFiles(
  material: CapturedMaterialRef,
  origin: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
  handlerSource?: string,
  pageContext?: PageContextHints
): Promise<MaterialResolutionOutcome> {
  const fallbackReq = material.action.url
    ? { url: material.action.url, method: "GET" as const }
    : buildOnclickFallbackRequest(material, origin, handlerSource, pageContext);

  if (!fallbackReq) {
    const handler = /^\s*([\w$]+)\s*\(/.exec(material.action.rawOnclick ?? "")?.[1] ?? "unknown";
    return {
      documents: [],
      stage: "unresolved_handler",
      candidateCount: 0,
      skippedReason: `Unresolved click handler for ${material.column}`,
      debugInfo: `stage=unresolved_handler candidates=0 handler=${handler}`,
    };
  }

  let currentStep = material.action.kind === "direct" ? "direct_file" : "action_44";
  let currentUrl = fallbackReq.url;

  try {
    const initial = await fetchBinary(fallbackReq.url, fetchImpl, signal, origin, {
      method: fallbackReq.method,
      body: fallbackReq.body,
      isAjax: isCourseRequest(currentUrl),
    });

    if (initial.classified.kind === "session_expired") {
      return {
        documents: [],
        stage: "session_expired",
        candidateCount: 1,
        sessionExpired: true,
        skippedReason: initial.classified.reason,
        debugInfo: `stage=session_expired step=${currentStep} candidates=1 url=${redactUrlForDebug(fallbackReq.url)} status=${initial.response.status}`,
      };
    }

    if (
      initial.classified.kind === "pdf" ||
      initial.classified.kind === "ppt" ||
      initial.classified.kind === "pptx"
    ) {
      return {
        documents: [
          {
            kind: initial.classified.kind,
            extension: initial.classified.extension!,
            mimeType: initial.classified.mimeType!,
            title: material.pageTitle,
            bytes: initial.bytes,
          },
        ],
        stage: "resolved",
        candidateCount: 1,
      };
    }

    if (initial.classified.kind !== "html_fragment") {
      const reason =
        initial.classified.reason ?? "File fetch failed or format unreadable";
      return {
        documents: [],
        stage: "file_fetch_failed",
        candidateCount: 1,
        skippedReason: reason,
        debugInfo: `stage=file_fetch_failed step=${currentStep} candidates=1 url=${redactUrlForDebug(fallbackReq.url)} status=${initial.response.status} kind=${initial.classified.kind}`,
      };
    }

    let baseUrl = initial.response.url || fallbackReq.url;
    let html = new TextDecoder("utf-8").decode(initial.bytes);

    // Hop 1 -> Hop 2: If actionType=44 returned the class viewer shell (#courseMaterialContent + #CourseContent),
    // automatically fetch the actionType=60 material tab content using its hidden inputs and tab data-url.
    const requestedTypeId =
      material.action.args?.[4] ?? COLUMN_TYPE_IDS[material.column] ?? "2";
    const shellFollowUp = extractCourseShellFollowUp(
      html,
      baseUrl,
      requestedTypeId,
      pageContext
    );

    if (shellFollowUp) {
      currentStep = "action_60";
      currentUrl = shellFollowUp.url;
      const tabResponse = await fetchBinary(shellFollowUp.url, fetchImpl, signal, origin, {
        isAjax: true,
      });
      if (tabResponse.classified.kind === "session_expired") {
        return {
          documents: [],
          stage: "session_expired",
          candidateCount: 1,
          sessionExpired: true,
          skippedReason: tabResponse.classified.reason,
          debugInfo: `stage=session_expired step=${currentStep} candidates=1 url=${redactUrlForDebug(shellFollowUp.url)} status=${tabResponse.response.status}`,
        };
      }
      if (
        tabResponse.classified.kind === "pdf" ||
        tabResponse.classified.kind === "ppt" ||
        tabResponse.classified.kind === "pptx"
      ) {
        return {
          documents: [
            {
              kind: tabResponse.classified.kind,
              extension: tabResponse.classified.extension!,
              mimeType: tabResponse.classified.mimeType!,
              title: material.pageTitle,
              bytes: tabResponse.bytes,
            },
          ],
          stage: "resolved",
          candidateCount: 1,
        };
      }
      if (tabResponse.classified.kind !== "html_fragment") {
        return {
          documents: [],
          stage: "file_fetch_failed",
          candidateCount: 1,
          skippedReason:
            tabResponse.classified.reason ?? "Failed to load material tab",
          debugInfo: `stage=file_fetch_failed candidates=1 url=${redactUrlForDebug(shellFollowUp.url)} status=${tabResponse.response.status}`,
        };
      }
      baseUrl = tabResponse.response.url || shellFollowUp.url;
      html = new TextDecoder("utf-8").decode(tabResponse.bytes);
    }

    const capturedHandlerNames = new Set(
      Object.keys(pageContext?.secondaryHandlerMap ?? {})
    );
    const inspection = inspectDetailHtml(html, baseUrl, {
      capturedHandlerNames,
    });

    // Resolve any secondary click handlers (e.g. loadIframe / downloadcoursedoc) using captured page definitions
    const discoveredLinks: DiscoveredFileLink[] = [...inspection.links];

    for (const click of inspection.unresolvedClicks) {
      const fnBody = pageContext?.secondaryHandlerMap?.[click.fnName];
      if (!fnBody) continue;
      const req = parseHandlerRequestFromSource(
        fnBody,
        click.args,
        baseUrl,
        pageContext
      );
      if (req) {
        discoveredLinks.push({
          url: req.url,
          title: click.title,
          source: "onclick",
          position: click.position,
        });
      }
    }

    const candidateLinks = orderDetailLinks(discoveredLinks);

    if (candidateLinks.length === 0) {
      if (inspection.isExplicitEmpty) {
        return {
          documents: [],
          stage: "empty_slides_view",
          candidateCount: 0,
          skippedReason: `Empty ${material.column} view (${inspection.emptyBannerText ?? "no content"})`,
          debugInfo: `stage=empty_slides_view candidates=0 url=${redactUrlForDebug(fallbackReq.url)} banner=${inspection.emptyBannerText ?? "empty"}`,
        };
      }

      const unresolvedNames = inspection.unresolvedClicks
        .map((c) => c.fnName)
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .join(",");

      return {
        documents: [],
        stage: "unresolved_handler",
        candidateCount: inspection.candidateElementsScanned,
        skippedReason: `Unresolved viewer or click handler in ${material.column} view`,
        debugInfo: `stage=unresolved_handler candidates=${inspection.candidateElementsScanned} url=${redactUrlForDebug(fallbackReq.url)} unresolved=[${unresolvedNames}]`,
      };
    }

    const documents: ResolvedDocument[] = [];
    const subErrors: string[] = [];

    for (let i = 0; i < candidateLinks.length; i++) {
      if (signal.aborted) break;
      const link = candidateLinks[i];
      currentStep = "download_file";
      currentUrl = link.url;

      const candidateUrls = [link.url];
      // If a PESU doc link resolved to root /downloadcoursedoc/<id> or /Academy/s/... and 404s, try PESU's verified /Academy/a/referenceMeterials/ paths
      const docMatch =
        /\/(downloadcoursedoc|downloadslidecoursedoc|downloadslide)\/([^/?#]+)/i.exec(
          link.url
        );
      if (docMatch && !link.url.includes("/Academy/a/referenceMeterials/")) {
        const docId = docMatch[2];
        const linkOrigin = new URL(link.url).origin;
        candidateUrls.push(
          `${linkOrigin}/Academy/a/referenceMeterials/downloadcoursedoc/${docId}`,
          `${linkOrigin}/Academy/a/referenceMeterials/downloadslidecoursedoc/${docId}`,
          `${linkOrigin}/Academy/s/referenceMeterials/downloadcoursedoc/${docId}`
        );
      }

      let child = await fetchBinary(candidateUrls[0], fetchImpl, signal, origin, {
        isAjax: isCourseRequest(candidateUrls[0]),
      });

      for (
        let altIdx = 1;
        altIdx < candidateUrls.length &&
        child.classified.kind !== "pdf" &&
        child.classified.kind !== "ppt" &&
        child.classified.kind !== "pptx" &&
        child.classified.kind !== "session_expired" &&
        child.response.status !== 401 &&
        child.response.status !== 403;
        altIdx++
      ) {
        currentUrl = candidateUrls[altIdx];
        child = await fetchBinary(currentUrl, fetchImpl, signal, origin, {
          isAjax: false,
        });
      }

      if (child.classified.kind === "session_expired") {
        return {
          documents: [],
          stage: "session_expired",
          candidateCount: candidateLinks.length,
          sessionExpired: true,
          skippedReason: child.classified.reason,
          debugInfo: `stage=session_expired step=${currentStep} candidates=${candidateLinks.length} url=${redactUrlForDebug(currentUrl)} status=${child.response.status}`,
        };
      }

      if (
        child.classified.kind === "pdf" ||
        child.classified.kind === "ppt" ||
        child.classified.kind === "pptx"
      ) {
        const chosenTitle =
          link.title && link.title.length > 1
            ? link.title
            : material.pageTitle;

        documents.push({
          kind: child.classified.kind,
          extension: child.classified.extension!,
          mimeType: child.classified.mimeType!,
          title: chosenTitle,
          bytes: child.bytes,
        });
        continue;
      }

      // Single viewer-iframe hop when a click leads to a viewer wrapper HTML fragment
      if (child.classified.kind === "html_fragment") {
        const viewerHtml = new TextDecoder("utf-8").decode(child.bytes);
        const viewerInspect = inspectDetailHtml(
          viewerHtml,
          child.response.url || link.url
        );
        let nestedResolved = false;

        for (const nested of viewerInspect.links) {
          if (signal.aborted) break;
          const nestedUrl = unwrapViewerUrl(
            nested.url,
            child.response.url || link.url
          );
          currentStep = "viewer_hop";
          currentUrl = nestedUrl;
          const nestedBin = await fetchBinary(nestedUrl, fetchImpl, signal, origin, {
            isAjax: isCourseRequest(nestedUrl),
          });
          if (nestedBin.classified.kind === "session_expired") {
            return {
              documents: [],
              stage: "session_expired",
              candidateCount: candidateLinks.length,
              sessionExpired: true,
              skippedReason: nestedBin.classified.reason,
              debugInfo: `stage=session_expired step=${currentStep} candidates=${candidateLinks.length} url=${redactUrlForDebug(currentUrl)} status=${nestedBin.response.status}`,
            };
          }
          if (
            nestedBin.classified.kind === "pdf" ||
            nestedBin.classified.kind === "ppt" ||
            nestedBin.classified.kind === "pptx"
          ) {
            nestedResolved = true;
            documents.push({
              kind: nestedBin.classified.kind,
              extension: nestedBin.classified.extension!,
              mimeType: nestedBin.classified.mimeType!,
              title: link.title && link.title.length > 1 ? link.title : material.pageTitle,
              bytes: nestedBin.bytes,
            });
          } else if (nestedBin.response.status === 401 || nestedBin.response.status === 403) {
            subErrors.push(
              nestedBin.classified.reason ??
                `Fetch failed (${nestedBin.classified.kind}, HTTP ${nestedBin.response.status}) at ${redactUrlForDebug(nestedUrl)}`
            );
          }
        }

        if (nestedResolved) continue;
      }

      subErrors.push(
        child.classified.reason ??
          `Fetch failed (${child.classified.kind}, HTTP ${child.response.status}) at ${redactUrlForDebug(link.url)}`
      );
    }

    if (documents.length === 0) {
      return {
        documents: [],
        stage: "file_fetch_failed",
        candidateCount: candidateLinks.length,
        skippedReason: subErrors[0] ?? "Candidate file fetches failed",
        debugInfo: `stage=file_fetch_failed candidates=${candidateLinks.length} urls=${JSON.stringify(
          candidateLinks.slice(0, 4).map((l) => redactUrlForDebug(l.url))
        )} errors=${subErrors.join("; ")}`,
      };
    }

    return {
      documents,
      stage: "resolved",
      candidateCount: candidateLinks.length,
      skippedReason: subErrors.length > 0 ? subErrors.join("; ") : undefined,
    };
  } catch (err) {
    if (signal.aborted) {
      return {
        documents: [],
        stage: "file_fetch_failed",
        candidateCount: 0,
        skippedReason: "Aborted",
      };
    }
    const timedOut = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
    const message = timedOut ? "Download timed out" : "Network error fetching file";
    return {
      documents: [],
      stage: "file_fetch_failed",
      candidateCount: 1,
      skippedReason: `${currentStep}: ${message}`,
      debugInfo: `stage=file_fetch_failed step=${currentStep} candidates=1 url=${redactUrlForDebug(currentUrl)} error=${message}`,
    };
  }
}
