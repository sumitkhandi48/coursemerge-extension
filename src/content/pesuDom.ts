import {
  MATERIAL_COLUMNS,
  type CapturedClassEntry,
  type CapturedMaterialRef,
  type CapturedUnitSnapshot,
  type MaterialActionHint,
  type MaterialColumn,
} from "@/shared/types";

const COLUMN_ALIASES: Record<MaterialColumn, string[]> = {
  Slides: ["slides", "slide", "ppt", "presentation"],
  Notes: ["notes", "note"],
  QB: ["qb", "question bank"],
  QA: ["qa", "q&a", "q & a"],
  Assignments: ["assignments", "assignment"],
};

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

export function sortSelectedColumns(cols: MaterialColumn[]): MaterialColumn[] {
  const set = new Set(cols);
  return MATERIAL_COLUMNS.filter((c) => set.has(c));
}

export function parseCourseHeader(doc: Document): {
  courseCode: string;
  courseTitle: string;
} {
  const candidates = [
    ...Array.from(
      doc.querySelectorAll(
        ".breadcrumb, [class*='breadcrum'], #StudentProfilePESUContent h1, #StudentProfilePESUContent h2, #StudentProfilePESUContent a, .page-header, h1, h2, .course-title, #courseTitle, .header-title"
      )
    ),
  ];

  for (const el of candidates) {
    const text = normalizeText(el.textContent);
    // Pattern seen on PESU: "My Courses > UE24CS351A : Database Management System"
    const match = /([A-Z]{2,}\d{2}[A-Z0-9]+)\s*[:\-–]\s*([^>\n]+)/i.exec(text);
    if (match) {
      return {
        courseCode: match[1].trim().toUpperCase(),
        courseTitle: match[2].trim(),
      };
    }
  }

  // Fallback: check top visible text in main content area before the tabs
  const mainText = normalizeText(
    doc.querySelector("#StudentProfilePESUContent, main, #main-content")?.textContent?.slice(0, 600)
  );
  const mainMatch = /([A-Z]{2,}\d{2}[A-Z0-9]+)\s*[:\-–]\s*([^\n>|]{3,80})/i.exec(mainText);
  if (mainMatch) {
    return {
      courseCode: mainMatch[1].trim().toUpperCase(),
      courseTitle: mainMatch[2].trim(),
    };
  }

  const pageTitle = normalizeText(doc.title);
  const titleMatch = /([A-Z]{2,}\d{2}[A-Z0-9]+)\s*[:\-–]\s*(.+)/i.exec(pageTitle);
  if (titleMatch) {
    return {
      courseCode: titleMatch[1].trim().toUpperCase(),
      courseTitle: titleMatch[2].trim(),
    };
  }

  return {
    courseCode: "PESU_Course",
    courseTitle: "Course Materials",
  };
}

function findUnitTabElements(doc: Document): Element[] {
  const candidates = Array.from(
    doc.querySelectorAll("a, button, li, div, span")
  );
  const unitLabels: Element[] = [];
  for (const el of candidates) {
    // Skip container elements that hold multiple unit items
    if (el.children.length > 4) continue;
    const txt = normalizeText(el.textContent);
    if (!txt || txt.length > 140) continue;
    if (/^unit\s*\d+\b/i.test(txt)) {
      unitLabels.push(el);
    }
  }
  return unitLabels;
}

function redactDebugToken(text: string): string {
  return text.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    "<uuid>"
  );
}

function collectUnitTabStrips(doc: Document): Element[][] {
  const unitEls = findUnitTabElements(doc);
  const byContainer = new Map<Element, Element[]>();

  for (const el of unitEls) {
    const containers = new Set<Element>();
    const semanticStrip = el.closest("ul, ol, [role='tablist'], nav");
    if (semanticStrip) containers.add(semanticStrip);
    if (el.parentElement) containers.add(el.parentElement);
    if (el.parentElement?.parentElement) {
      containers.add(el.parentElement.parentElement);
    }
    for (const c of containers) {
      const list = byContainer.get(c) ?? [];
      list.push(el);
      byContainer.set(c, list);
    }
  }

  const strips: Element[][] = [];
  for (const [, items] of byContainer) {
    // Deduplicate nested <li> / <a> / <span> representing the same tab
    const uniqueTabs = items.filter(
      (el) => !items.some((other) => other !== el && el.contains(other))
    );
    const distinctUnits = new Set(
      uniqueTabs.map((el) => {
        const m = normalizeText(el.textContent).match(/^unit\s*(\d+)/i);
        return m ? m[1] : normalizeText(el.textContent).toLowerCase();
      })
    );
    if (uniqueTabs.length >= 2 && distinctUnits.size >= 2) {
      strips.push(uniqueTabs);
    }
  }

  // Prefer strips where tabs represent direct sibling items (fewer extraneous items)
  strips.sort((a, b) => a.length - b.length);
  return strips;
}

function findActiveUnitFromStrips(
  doc: Document,
  strips: Element[][]
): { unitName: string; element: Element | null; reason: string; debug: string } {
  const view = doc.defaultView;
  const activeUnitId = normalizeText(
    doc
      .querySelector<HTMLInputElement>(
        "input#courseunitid, input[name='courseunitid']"
      )
      ?.value
  );

  const debugParts: string[] = [];

  for (const uniqueTabs of strips) {
    // 1. Check active/selected class or aria attribute on the tab or its wrapper/child
    const activeSel =
      "[class*='active' i], [class*='selected' i], [class*='current' i], [aria-selected='true'], [aria-current]";
    for (const el of uniqueTabs) {
      const target = el.closest("li, [role='tab'], a, button") ?? el;
      const isMarked =
        el.matches(activeSel) ||
        target.matches(activeSel) ||
        Boolean(el.querySelector(activeSel));
      if (isMarked) {
        const txt = normalizeText(el.textContent);
        return { unitName: txt, element: el, reason: "strip-class", debug: "" };
      }
    }

    // 2. Match hidden #courseunitid value against tab attributes / onclick
    if (activeUnitId && activeUnitId.length >= 4) {
      for (const el of uniqueTabs) {
        const tabWrapper = el.closest("li, [role='tab']") ?? el;
        const attrs = [
          el.id,
          el.getAttribute("onclick") ?? "",
          el.getAttribute("href") ?? "",
          el.getAttribute("data-unitid") ?? "",
          tabWrapper.id,
          tabWrapper.getAttribute("onclick") ?? "",
        ].join(" ");
        if (attrs.includes(activeUnitId)) {
          const txt = normalizeText(el.textContent);
          return {
            unitName: txt,
            element: el,
            reason: "courseunitid-attr",
            debug: "",
          };
        }
      }
    }

    // 3. Computed style inspection (bottom border, color/background/font-weight outlier)
    if (view?.getComputedStyle) {
      const styles = uniqueTabs.map((el) => {
        const target = el.closest("li, [role='tab']") ?? el;
        const st = view.getComputedStyle(target);
        const aSt = view.getComputedStyle(el);
        const borderW =
          parseFloat(aSt.borderBottomWidth || "0") ||
          parseFloat(st.borderBottomWidth || "0");
        const fontW = Math.max(
          parseInt(aSt.fontWeight || "400", 10) || 400,
          parseInt(st.fontWeight || "400", 10) || 400
        );
        return {
          el,
          txt: normalizeText(el.textContent),
          borderW,
          borderColor: aSt.borderBottomColor || st.borderBottomColor,
          color: aSt.color || st.color,
          bg:
            aSt.backgroundColor !== "rgba(0, 0, 0, 0)" &&
            aSt.backgroundColor !== "transparent"
              ? aSt.backgroundColor
              : st.backgroundColor,
          fontW,
          cls: redactDebugToken(
            `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").trim()}|li.${(target.getAttribute("class") ?? "").trim()}`
          ),
        };
      });

      if (debugParts.length === 0) {
        debugParts.push(
          styles
            .slice(0, 6)
            .map(
              (s) =>
                `${s.txt}[${s.cls};bw=${s.borderW};col=${s.color};bg=${s.bg};fw=${s.fontW}]`
            )
            .join(" | ")
        );
      }

      const withBorder = styles.filter(
        (s) =>
          s.borderW >= 1.5 &&
          s.borderColor !== "rgba(0, 0, 0, 0)" &&
          s.borderColor !== "transparent"
      );
      if (withBorder.length === 1) {
        return {
          unitName: withBorder[0].txt,
          element: withBorder[0].el,
          reason: "computed-border",
          debug: debugParts.join(" ; "),
        };
      }

      const sigCounts = new Map<string, number>();
      for (const s of styles) {
        const sig = `${s.color}|${s.bg}|${s.fontW >= 600 ? "b" : "n"}`;
        sigCounts.set(sig, (sigCounts.get(sig) ?? 0) + 1);
      }
      const outlier = styles.find(
        (s) =>
          sigCounts.get(`${s.color}|${s.bg}|${s.fontW >= 600 ? "b" : "n"}`) === 1
      );
      if (outlier) {
        return {
          unitName: outlier.txt,
          element: outlier.el,
          reason: "computed-outlier",
          debug: debugParts.join(" ; "),
        };
      }
    }
  }

  return {
    unitName: "",
    element: null,
    reason: strips.length === 0 ? "no-strips" : "no-active-in-strip",
    debug: debugParts.join(" ; "),
  };
}

export function findActiveUnitTab(doc: Document): {
  unitName: string;
  unitContainer: Element | null;
  unitTabsDebug?: string;
} {
  const activeTabSelectors = [
    "#courselistunit li.active a",
    "#courselistunit li.active",
    "#courselistunit a.active",
    "[id*='unit' i] li.active a",
    "[id*='unit' i] a.active",
    ".nav-tabs li.active a",
    ".nav-tabs a.active",
    "[role='tab'][aria-selected='true']",
    "ul.nav li.active",
  ];

  let activeTabText = "";
  let activeTabEl: Element | null = null;
  let detectSource = "selector";

  for (const sel of activeTabSelectors) {
    const matches = Array.from(doc.querySelectorAll(sel));
    for (const el of matches) {
      const txt = normalizeText(el.textContent);
      if (txt.length > 140) continue;
      if (/\bunit\s*\d+\b/i.test(txt)) {
        activeTabText = txt;
        activeTabEl = el;
        break;
      }
    }
    if (activeTabEl) break;
  }

  let stripDebug = "";
  if (!activeTabText) {
    const strips = collectUnitTabStrips(doc);
    const fromStrips = findActiveUnitFromStrips(doc, strips);
    if (fromStrips.unitName) {
      activeTabText = fromStrips.unitName;
      activeTabEl = fromStrips.element;
      detectSource = fromStrips.reason;
    } else {
      detectSource = fromStrips.reason;
      stripDebug = fromStrips.debug;
    }
  }

  // Locate the visible unit table container
  let unitContainer: Element | null = null;
  if (activeTabEl) {
    const href = activeTabEl.getAttribute("href") ?? activeTabEl.getAttribute("data-target");
    if (href && href.startsWith("#") && href.length > 1) {
      unitContainer = doc.querySelector(href);
    }
  }

  if (!unitContainer) {
    unitContainer =
      doc.querySelector(".tab-pane.active, [role='tabpanel']:not([hidden])") ??
      findUnitTable(doc)?.closest("div, section") ??
      doc.body;
  }

  // Fallback: correlate active tab-pane ID back to its tab link
  if (!activeTabText && unitContainer?.id) {
    const tabForPanel = doc.querySelector(
      `a[href="#${unitContainer.id}"], [data-target="#${unitContainer.id}"]`
    );
    const panelTabText = normalizeText(tabForPanel?.textContent);
    if (panelTabText && /\bunit\s*\d+\b/i.test(panelTabText)) {
      activeTabText = panelTabText;
      detectSource = "tabpanel-href";
    }
  }

  return {
    unitName: activeTabText || "Unit 1",
    unitContainer,
    unitTabsDebug: `src=${detectSource}${stripDebug ? ` tabs=${stripDebug}` : ""}`,
  };
}

function matchMaterialColumn(headerText: string): MaterialColumn | null {
  const lower = normalizeText(headerText).toLowerCase();
  for (const col of MATERIAL_COLUMNS) {
    const aliases = COLUMN_ALIASES[col];
    if (aliases.some((alias) => lower === alias || lower.startsWith(`${alias} `))) {
      return col;
    }
  }
  return null;
}

export function findUnitTable(scope: Element | Document): HTMLTableElement | null {
  const tables = Array.from(scope.querySelectorAll("table"));
  for (const table of tables) {
    const headers = Array.from(table.querySelectorAll("thead th, tr:first-child th")).map(
      (th) => normalizeText(th.textContent).toLowerCase()
    );
    if (
      headers.some((h) => h === "class" || h.includes("topic")) &&
      headers.some((h) => h.includes("slide") || h.includes("notes"))
    ) {
      return table;
    }
  }
  return null;
}

function extractActionHint(cell: Element, pageUrl: string): MaterialActionHint | null {
  const text = normalizeText(cell.textContent);
  if (!text || text === "-" || text === "0") {
    return null;
  }

  const clickable =
    cell.querySelector("a, button, [onclick], [data-href], [data-url]") ?? cell;

  const rawOnclick =
    clickable.getAttribute("onclick") ?? cell.getAttribute("onclick") ?? undefined;
  const href =
    clickable.getAttribute("href") ??
    clickable.getAttribute("data-href") ??
    clickable.getAttribute("data-url") ??
    undefined;

  if (href && !href.startsWith("#") && !/^javascript:/i.test(href)) {
    const resolved = new URL(href, pageUrl).toString();
    const isDirectFile = /\.(pdf|pptx?|zip)(\?|$)/i.test(resolved) ||
      /download/i.test(resolved);
    return {
      kind: isDirectFile ? "direct" : "pesu-detail",
      url: resolved,
      rawOnclick,
    };
  }

  if (rawOnclick) {
    // Capture both quoted string args and unquoted numeric args (e.g. handleclasscoursecontentunit('uuid', '10001', '10002', '1', 2, event))
    const argMatches: string[] = [];
    for (const m of rawOnclick.matchAll(/['"]([^'"]+)['"]|(?<![\w.])(\d+)(?![\w.])/g)) {
      argMatches.push(m[1] ?? m[2]);
    }
    const explicitUrl = argMatches.find((a) => a.startsWith("/") || a.startsWith("http"));
    return {
      kind: explicitUrl ? "pesu-detail" : "onclick-js",
      url: explicitUrl ? new URL(explicitUrl, pageUrl).toString() : undefined,
      rawOnclick,
      args: argMatches,
    };
  }

  return null;
}

function getFullClassTitle(cell: Element): string {
  const titleAttr =
    cell.getAttribute("title") ??
    cell.getAttribute("data-original-title") ??
    cell.querySelector("[title], [data-original-title]")?.getAttribute("title") ??
    cell.querySelector("[data-original-title]")?.getAttribute("data-original-title");

  return normalizeText(titleAttr) || normalizeText(cell.textContent) || "Untitled Class";
}

export function extractUnitSnapshotFromDocument(
  doc: Document,
  pageUrl: string,
  selectedColumnsInput: MaterialColumn[] = ["Slides"]
): CapturedUnitSnapshot | null {
  const origin = new URL(pageUrl).origin;
  const selectedColumns = sortSelectedColumns(selectedColumnsInput);
  if (selectedColumns.length === 0) return null;

  const { courseCode, courseTitle } = parseCourseHeader(doc);
  const { unitName, unitContainer, unitTabsDebug } = findActiveUnitTab(doc);
  const table =
    (unitContainer ? findUnitTable(unitContainer) : null) ?? findUnitTable(doc);

  if (!table) return null;

  const headerCells = Array.from(
    table.querySelectorAll("thead th, tr:first-child th")
  );
  let classColIdx = 0;
  const colIndexMap = new Map<MaterialColumn, number>();

  headerCells.forEach((th, idx) => {
    const text = normalizeText(th.textContent).toLowerCase();
    if (text === "class" || text.includes("topic")) {
      classColIdx = idx;
      return;
    }
    const matched = matchMaterialColumn(text);
    if (matched) {
      colIndexMap.set(matched, idx);
    }
  });

  const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
  const rows =
    bodyRows.length > 0
      ? bodyRows
      : Array.from(table.querySelectorAll("tr")).slice(1);

  const classes: CapturedClassEntry[] = [];

  rows.forEach((row, rowIndex) => {
    const cells = Array.from(row.querySelectorAll("td"));
    if (cells.length === 0) return;

    const classCell = cells[classColIdx] ?? cells[0];
    const classTitle = getFullClassTitle(classCell);
    const materials: CapturedMaterialRef[] = [];

    // Strict intra-class column order: Slides -> Notes -> QB -> QA -> Assignments
    MATERIAL_COLUMNS.forEach((col, columnOrder) => {
      if (!selectedColumns.includes(col)) return;
      const cellIdx = colIndexMap.get(col);
      if (cellIdx == null || cellIdx >= cells.length) return;

      const cell = cells[cellIdx];
      const action = extractActionHint(cell, pageUrl);
      if (!action) return;

      materials.push({
        id: `c${rowIndex}-${col.toLowerCase()}`,
        classIndex: rowIndex,
        classTitle,
        column: col,
        columnOrder,
        pageTitle:
          col === "Slides" ? classTitle : `${classTitle} - ${col}`,
        action,
      });
    });

    classes.push({
      classIndex: rowIndex,
      classTitle,
      materials,
    });
  });

  return {
    origin,
    pageUrl,
    courseCode,
    courseTitle,
    unitName,
    selectedColumns,
    classes,
    unitTabsDebug,
  };
}

export {
  extractFileLinksFromDetailHtml,
  unwrapViewerUrl,
  type DiscoveredFileLink,
} from "@/shared/htmlDetailParser";
