import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
} from "pdf-lib";

export interface PdfMergeSource {
  itemId: string;
  classIndex: number;
  classTitle: string;
  pageTitle: string;
  bytes: Uint8Array;
}

export interface MergedItemStats {
  itemId: string;
  pageCount: number;
  startPageNumber: number; // 1-based
}

export interface FailedPdfSource {
  itemId: string;
  reason: string;
}

export interface PdfMergeResult {
  bytes: Uint8Array;
  totalPages: number;
  bookmarks: Array<{
    classIndex: number;
    title: string;
    pageNumber: number; // 1-based
  }>;
  mergedItems: MergedItemStats[];
  failedItems: FailedPdfSource[];
}

/**
 * Merges PDF buffers in exact caller order and writes PDF /Outlines bookmarks
 * pointing to the first page successfully merged for each class.
 */
export async function mergeCoursePdfs(
  sources: PdfMergeSource[],
  metadata?: { title?: string; subject?: string }
): Promise<PdfMergeResult> {
  const merged = await PDFDocument.create();
  if (metadata?.title) merged.setTitle(metadata.title);
  if (metadata?.subject) merged.setSubject(metadata.subject);
  merged.setCreator("CourseMerge Extension");

  const firstPageByClass = new Map<
    number,
    { classIndex: number; title: string; pageRef: PDFRef; pageNumber: number }
  >();
  const mergedItems: MergedItemStats[] = [];
  const failedItems: FailedPdfSource[] = [];

  for (const src of sources) {
    try {
      const doc = await PDFDocument.load(src.bytes, {
        ignoreEncryption: false,
      });
      const indices = doc.getPageIndices();
      if (indices.length === 0) {
        failedItems.push({
          itemId: src.itemId,
          reason: "PDF contained zero pages",
        });
        continue;
      }

      const startPageNumber = merged.getPageCount() + 1;
      const copiedPages = await merged.copyPages(doc, indices);
      let firstCopiedRef: PDFRef | null = null;

      for (const page of copiedPages) {
        merged.addPage(page);
        if (!firstCopiedRef) {
          firstCopiedRef = page.ref;
        }
      }

      if (firstCopiedRef && !firstPageByClass.has(src.classIndex)) {
        firstPageByClass.set(src.classIndex, {
          classIndex: src.classIndex,
          title: src.classTitle,
          pageRef: firstCopiedRef,
          pageNumber: startPageNumber,
        });
      }

      mergedItems.push({
        itemId: src.itemId,
        pageCount: copiedPages.length,
        startPageNumber,
      });
    } catch (err) {
      failedItems.push({
        itemId: src.itemId,
        reason:
          err instanceof Error
            ? `Unreadable PDF (${err.message})`
            : "Unreadable or encrypted PDF",
      });
    }
  }

  const bookmarks = Array.from(firstPageByClass.values()).sort(
    (a, b) => a.classIndex - b.classIndex
  );

  if (bookmarks.length > 0 && merged.getPageCount() > 0) {
    attachOutlines(merged, bookmarks);
  }

  const bytes = await merged.save();
  return {
    bytes,
    totalPages: merged.getPageCount(),
    bookmarks: bookmarks.map((b) => ({
      classIndex: b.classIndex,
      title: b.title,
      pageNumber: b.pageNumber,
    })),
    mergedItems,
    failedItems,
  };
}

function attachOutlines(
  doc: PDFDocument,
  bookmarks: Array<{ title: string; pageRef: PDFRef }>
) {
  const ctx = doc.context;
  const outlinesRef = ctx.nextRef();
  const itemRefs = bookmarks.map(() => ctx.nextRef());

  bookmarks.forEach((bm, idx) => {
    const dict = ctx.obj({
      Title: PDFHexString.fromText(bm.title),
      Parent: outlinesRef,
      Dest: ctx.obj([bm.pageRef, PDFName.of("Fit")]),
    });

    if (idx > 0) {
      dict.set(PDFName.of("Prev"), itemRefs[idx - 1]);
    }
    if (idx < bookmarks.length - 1) {
      dict.set(PDFName.of("Next"), itemRefs[idx + 1]);
    }

    ctx.assign(itemRefs[idx], dict);
  });

  const outlinesDict = ctx.obj({
    Type: PDFName.of("Outlines"),
    First: itemRefs[0],
    Last: itemRefs[itemRefs.length - 1],
    Count: PDFNumber.of(bookmarks.length),
  });

  ctx.assign(outlinesRef, outlinesDict);
  doc.catalog.set(PDFName.of("Outlines"), outlinesRef);
  doc.catalog.set(PDFName.of("PageMode"), PDFName.of("UseOutlines"));
}

export interface InspectedBookmark {
  title: string;
  targetPageNumber: number; // 1-based
}

/**
 * Reads top-level /Outlines entries and resolves each /Dest target page to its 1-based page number.
 */
export async function inspectPdfOutlines(
  pdfBytes: Uint8Array
): Promise<InspectedBookmark[]> {
  const doc = await PDFDocument.load(pdfBytes);
  const ctx = doc.context;
  const pages = doc.getPages();
  const pageIndexByTag = new Map<string, number>();
  pages.forEach((p, idx) => pageIndexByTag.set(p.ref.toString(), idx + 1));

  const outlinesRef = doc.catalog.get(PDFName.of("Outlines"));
  if (!outlinesRef) return [];
  const outlinesDict = ctx.lookupMaybe(outlinesRef, PDFDict);
  if (!outlinesDict) return [];

  const result: InspectedBookmark[] = [];
  let cursor = outlinesDict.get(PDFName.of("First"));

  while (cursor) {
    const item = ctx.lookupMaybe(cursor, PDFDict);
    if (!item) break;

    const rawTitle = item.get(PDFName.of("Title"));
    let title = "";
    if (rawTitle instanceof PDFHexString || rawTitle instanceof PDFString) {
      title = rawTitle.decodeText();
    }

    const rawDest = item.get(PDFName.of("Dest"));
    const destArr = ctx.lookupMaybe(rawDest, PDFArray);
    let targetPageNumber = -1;
    if (destArr && destArr.size() > 0) {
      const pageRef = destArr.get(0);
      if (pageRef instanceof PDFRef) {
        targetPageNumber = pageIndexByTag.get(pageRef.toString()) ?? -1;
      }
    }

    result.push({ title, targetPageNumber });
    cursor = item.get(PDFName.of("Next"));
  }

  return result;
}
