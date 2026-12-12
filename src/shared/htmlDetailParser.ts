export interface DiscoveredFileLink {
  url: string;
  title?: string;
  source: "embed" | "anchor" | "data-attr" | "onclick" | "script";
  position: number;
}

export interface UnresolvedHandlerCandidate {
  fnName: string;
  args: string[];
  title?: string;
  position: number;
}

export interface DetailHtmlExtractionResult {
  links: DiscoveredFileLink[];
  unresolvedClicks: UnresolvedHandlerCandidate[];
  isExplicitEmpty: boolean;
  emptyBannerText?: string;
  candidateElementsScanned: number;
}

export interface CourseShellFollowUp {
  url: string;
}

export function orderDetailLinks(links: DiscoveredFileLink[]): DiscoveredFileLink[] {
  const seen = new Set<string>();
  return links
    .sort((a, b) => Number(a.source === "script") - Number(b.source === "script") || a.position - b.position)
    .filter(({ url }) => {
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
}

function decodeEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " "));
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i"
  );
  const m = re.exec(attrs);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw != null ? decodeEntities(raw) : undefined;
}

function readInputValue(html: string, idOrName: string): string | undefined {
  const inputRe = new RegExp(
    `<input\\b[^>]*\\b(?:id|name)\\s*=\\s*["']${idOrName}["'][^>]*>`,
    "i"
  );
  const match = inputRe.exec(html);
  if (!match) return undefined;
  return readAttr(match[0], "value") ?? "";
}

function isNavigationUrl(url: string, text?: string): boolean {
  const lowerUrl = url.toLowerCase();
  const lowerText = (text ?? "").toLowerCase();

  if (
    /back to units|home|my courses|previous|next unit/i.test(lowerText) ||
    /\/academy\/s\/\d+\/\d+\/\d+\/\d+/i.test(lowerUrl) ||
    lowerUrl.includes("studentprofilepesu")
  ) {
    return true;
  }
  return false;
}

function isNavigationClickHandler(fnName: string): boolean {
  return /^(?:handleshowmore|coursecontentinfo|handleclasscoursecontentunit|openelemfullscreen|coursecontenttabevents)$/i.test(
    fnName.trim()
  );
}

function looksLikeRelativeDocPath(candidate: string): boolean {
  const c = candidate.trim();
  if (!c || c.startsWith("#") || /^javascript:/i.test(c) || /^data:/i.test(c)) {
    return false;
  }
  if (/^(https?:)?\/\//i.test(c) || c.startsWith("/")) {
    return true;
  }
  if (/\.(pdf|pptx?|zip)(\?|$|#)/i.test(c)) {
    return true;
  }
  if (c.includes("/") || c.includes("?")) {
    return !/\s/.test(c);
  }
  return false;
}

export function unwrapViewerUrl(rawUrl: string, baseUrl: string): string {
  try {
    const parsed = new URL(rawUrl, baseUrl);
    if (
      parsed.hostname.includes("officeapps.live.com") ||
      parsed.hostname.includes("docs.google.com")
    ) {
      const inner = parsed.searchParams.get("src") ?? parsed.searchParams.get("url");
      if (inner) return unwrapViewerUrl(inner, baseUrl);
    }
    const fileParam = parsed.searchParams.get("file");
    if (fileParam) {
      return unwrapViewerUrl(fileParam, baseUrl);
    }
    // Strip PDF viewer hash directives (#view=FitH&toolbar=0...) before fetch
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return rawUrl.split("#")[0];
  }
}

function extractCallArgs(argListRaw: string): string[] {
  const out: string[] = [];
  for (const m of argListRaw.matchAll(/['"]([^'"]*)['"]|(?<![\w.])(\d+)(?![\w.])/g)) {
    out.push(m[1] ?? m[2]);
  }
  return out;
}

/**
 * Detects PESU's actionType=44 class shell (#courseMaterialContent + empty #CourseContent)
 * and builds the follow-up actionType=60 request that loads the selected material tab.
 */
export function extractCourseShellFollowUp(
  html: string,
  baseUrl: string,
  requestedTypeId: string,
  pageContext?: { menuId?: string; subType?: string }
): CourseShellFollowUp | null {
  if (
    !html.includes("courseMaterialContent") &&
    !html.includes("id=\"CourseContent\"") &&
    !html.includes("id='CourseContent'")
  ) {
    return null;
  }

  const courseunitid = readInputValue(html, "courseunitid");
  const coursecontentid = readInputValue(html, "coursecontentid");
  const classno = readInputValue(html, "classno");
  const subType = readInputValue(html, "subType") ?? pageContext?.subType ?? "";

  // Match tab anchor: <a ... id="contentType_2" data-url="6403/60/2/10001" ...>
  const tabAnchorRe = new RegExp(
    `<a\\b[^>]*\\bid\\s*=\\s*["']contentType_${requestedTypeId}["'][^>]*>`,
    "i"
  );
  const tabMatch = tabAnchorRe.exec(html);
  const dataUrl = tabMatch ? readAttr(tabMatch[0], "data-url") : undefined;

  let controllerMode = "6403";
  let actionType = "60";
  let id = requestedTypeId;
  let selectedData = "";

  if (dataUrl) {
    const parts = dataUrl.split("/").filter(Boolean);
    if (parts.length >= 4) {
      [controllerMode, actionType, id, selectedData] = parts;
    }
  }

  // Fallback selectedData from request query or breadcrumb onclick
  if (!selectedData) {
    try {
      const reqUrl = new URL(baseUrl);
      selectedData =
        reqUrl.searchParams.get("subjectid") ??
        reqUrl.searchParams.get("selectedData") ??
        "";
    } catch {
      selectedData = "";
    }
  }

  if (!courseunitid && !coursecontentid) {
    return null;
  }

  const params = new URLSearchParams({
    controllerMode,
    actionType,
    selectedData,
    id,
    unitid: courseunitid ?? "",
    coursecontentid: coursecontentid ?? "",
    classno: classno ?? "1",
    subType,
  });
  if (pageContext?.menuId) {
    params.set("menuId", pageContext.menuId);
  }

  const endpoint = new URL("/Academy/s/studentProfilePESUAdmin", baseUrl);
  endpoint.search = params.toString();
  return { url: endpoint.toString() };
}

/**
 * Inspects a PESU detail HTML fragment and separates:
 * - resolved document/viewer URLs (handling relative URLs and extensionless endpoints)
 * - unresolved JS click handlers
 * - explicit empty-state messages ("No Slides Content to Display")
 */
export function inspectDetailHtml(
  html: string,
  baseUrl: string,
  options?: { capturedHandlerNames?: Set<string> }
): DetailHtmlExtractionResult {
  const links: DiscoveredFileLink[] = [];
  const unresolvedClicks: UnresolvedHandlerCandidate[] = [];
  let candidateElementsScanned = 0;

  const pushLink = (
    url: string,
    source: DiscoveredFileLink["source"],
    position: number,
    title?: string
  ) => {
    const resolved = unwrapViewerUrl(url, baseUrl);
    if (!resolved || resolved.startsWith("#") || /^javascript:/i.test(resolved)) {
      return;
    }
    if (isNavigationUrl(resolved, title)) {
      return;
    }
    links.push({
      url: resolved,
      source,
      position,
      title: title ? decodeEntities(title) : undefined,
    });
  };

  const plainVisible = stripTags(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
  );
  const emptyMatch =
    /(No\s+(?:Slides|Notes|Assignments|QB|QA|AV Summary|Reference\s*Materials?)\s+Content\s+to\s+Display|No\s+data\s+available)/i.exec(
      plainVisible
    );

  // 1. Embedded viewers (iframe / embed / object)
  const embedRe = /<(iframe|embed|object)\b([^>]*)>/gi;
  for (const m of html.matchAll(embedRe)) {
    candidateElementsScanned += 1;
    const attrs = m[2];
    const src =
      readAttr(attrs, "src") ??
      readAttr(attrs, "data-src") ??
      readAttr(attrs, "data");
    if (src && !/^about:blank$/i.test(src)) {
      pushLink(src, "embed", m.index);
    }
  }

  // 2. Anchor links <a ...>...</a>
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(anchorRe)) {
    const attrs = m[1];
    const inner = m[2];
    const text = stripTags(inner);

    const raw =
      readAttr(attrs, "href") ??
      readAttr(attrs, "data-href") ??
      readAttr(attrs, "data-url") ??
      readAttr(attrs, "data-src");
    if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) continue;

    // Skip PESU tab switcher anchors (#contentType_2 data-url="6403/60/2/...")
    if (/^\d+\/\d+\/\d+\/\d+$/.test(raw)) continue;

    candidateElementsScanned += 1;
    const hasDocIcon =
      /fa-eye|glyphicon-eye-open|download|file-pdf|file-powerpoint/i.test(inner);
    if (
      /\.(pdf|pptx?|zip)(\?|$|#)/i.test(raw) ||
      /download|reference|slide|note|material|document|view|stream|coursedoc/i.test(
        raw
      ) ||
      hasDocIcon
    ) {
      pushLink(raw, "anchor", m.index, text);
    }
  }

  // 3. Elements with data-* URLs or inline onclick download/viewer calls
  const tagAttrRe =
    /<[a-z0-9]+\b([^>]*\b(?:onclick|data-href|data-url|data-src)\s*=[^>]*)>([\s\S]{0,400}?)(?=<\/(?:div|li|tr|td|a|button|span)|$)/gi;
  for (const m of html.matchAll(tagAttrRe)) {
    const attrs = m[1];
    const text = stripTags(m[2]);

    const dataUrl =
      readAttr(attrs, "data-href") ??
      readAttr(attrs, "data-url") ??
      readAttr(attrs, "data-src");
    if (dataUrl && looksLikeRelativeDocPath(dataUrl)) {
      candidateElementsScanned += 1;
      pushLink(dataUrl, "data-attr", m.index, text);
    }

    const onclick = readAttr(attrs, "onclick");
    if (!onclick) continue;

    const callMatch = /([a-zA-Z0-9_$]+)\s*\(([^)]*)\)/.exec(onclick);
    const fnName = callMatch?.[1] ?? "inline";
    if (isNavigationClickHandler(fnName)) {
      continue;
    }

    candidateElementsScanned += 1;
    const callArgs = callMatch ? extractCallArgs(callMatch[2]) : [];

    // Prefer any explicit path/URL argument in ANY position (e.g. loadIframe('/Academy/a/referenceMeterials/downloadslidecoursedoc/...#view=FitH', 'uuid'))
    const explicitPathArg = callArgs.find((a) => looksLikeRelativeDocPath(a));
    if (explicitPathArg) {
      pushLink(explicitPathArg, "onclick", m.index, text);
      continue;
    }

    const hasCapturedTemplate = Boolean(
      options?.capturedHandlerNames?.has(fnName)
    );
    const knownSingleArg =
      !hasCapturedTemplate &&
      /(downloadcoursedoc|downloadslide|download[a-zA-Z]*|view[a-zA-Z]*|load[a-zA-Z]*|open[a-zA-Z]*|preview[a-zA-Z]*)/i.test(
        fnName
      ) &&
      callArgs[0] &&
      !callArgs[0].includes(" ");

    if (knownSingleArg && callArgs.length === 1) {
      const origin = new URL(baseUrl).origin;
      const endpoint = fnName.toLowerCase().includes("coursedoc")
        ? "downloadcoursedoc"
        : "downloadslide";
      pushLink(
        `${origin}/Academy/s/referenceMeterials/${endpoint}/${encodeURIComponent(callArgs[0])}`,
        "onclick",
        m.index,
        text
      );
      continue;
    }

    if (callMatch) {
      unresolvedClicks.push({
        fnName,
        args: callArgs,
        position: m.index,
        title: text || undefined,
      });
    }
  }

  // 4. Direct referenceMeterials or document URLs embedded inside inline scripts (excluding CSS/JS assets)
  for (const m of html.matchAll(
    /['"]((?:(?:https?:\/\/[^'"]+|\/?Academy\/[sa]\/[^'"]*?)(?:referenceMeterials|downloadslidecoursedoc|downloadslide|downloadcoursedoc)[^'"]*|referenceMeterials\/[^'"]+|(?:https?:\/\/|\/)[^'"]+\.(?:pdf|pptx?)(?:\?[^'"]*)?(?:#[^'"]*)?))['"]/gi
  )) {
    candidateElementsScanned += 1;
    pushLink(m[1], "script", m.index);
  }

  return {
    links: orderDetailLinks(links),
    unresolvedClicks,
    isExplicitEmpty:
      Boolean(emptyMatch) &&
      links.length === 0 &&
      unresolvedClicks.length === 0,
    emptyBannerText: emptyMatch?.[1],
    candidateElementsScanned,
  };
}

export function extractFileLinksFromDetailHtml(
  html: string,
  baseUrl: string
): DiscoveredFileLink[] {
  return inspectDetailHtml(html, baseUrl).links;
}
