import {
  resolveMaterialFiles,
  type FetchLike,
  type MaterialResolutionOutcome,
  type ResolvedDocument,
} from "@/background/materialResolver";
import { mergeCoursePdfs, type PdfMergeSource } from "@/lib/pdfMerge";
import { buildStoreZip, type ZipEntryInput } from "@/lib/zipArchive";
import {
  FilenameAllocator,
  buildCombinedPdfFilename,
  buildUnitBaseFolder,
  sanitizeSegment,
} from "@/shared/filenames";
import {
  MATERIAL_COLUMNS,
  type CapturedMaterialRef,
  type CapturedUnitSnapshot,
  type ClassProgress,
  type ItemProgress,
  type MergeJobState,
  type SkippedItem,
} from "@/shared/types";

const PARALLEL_MATERIAL_DOWNLOADS = 2;

export interface JobRunnerPlatform {
  fetchImpl: FetchLike;
  saveFile: (params: {
    bytes: Uint8Array;
    mimeType: string;
    relativePath: string;
  }) => Promise<void>;
  onStateChange: (state: MergeJobState) => Promise<void> | void;
}

function columnRank(col: string): number {
  const idx = MATERIAL_COLUMNS.indexOf(col as (typeof MATERIAL_COLUMNS)[number]);
  return idx === -1 ? 99 : idx;
}

export function createInitialJobState(
  snapshot: CapturedUnitSnapshot,
  jobId: string
): MergeJobState {
  const classes: ClassProgress[] = snapshot.classes
    .slice()
    .sort((a, b) => a.classIndex - b.classIndex)
    .map((cls) => {
      const sortedMaterials = cls.materials
        .slice()
        .sort((a, b) => columnRank(a.column) - columnRank(b.column));

      const items: ItemProgress[] = sortedMaterials.map((m) => ({
        id: m.id,
        classIndex: cls.classIndex,
        classTitle: cls.classTitle,
        column: m.column,
        columnOrder: columnRank(m.column),
        pageTitle: m.pageTitle,
        status: "pending",
      }));

      return {
        classIndex: cls.classIndex,
        classTitle: cls.classTitle,
        items,
      };
    });

  const totalItems = classes.reduce((sum, c) => sum + c.items.length, 0);

  return {
    jobId,
    status: "running",
    phase: "resolving",
    startedAt: Date.now(),
    origin: snapshot.origin,
    loginUrl: `${snapshot.origin}/Academy/`,
    courseCode: snapshot.courseCode,
    courseTitle: snapshot.courseTitle,
    unitName: snapshot.unitName,
    selectedColumns: snapshot.selectedColumns,
    totalItems,
    processedItems: 0,
    classes,
    outputs: {
      combinedPageCount: 0,
      bookmarkCount: 0,
      individualPdfPaths: [],
      pptPaths: [],
      skipped: [],
    },
  };
}

function cloneState(state: MergeJobState): MergeJobState {
  return typeof structuredClone === "function"
    ? structuredClone(state)
    : (JSON.parse(JSON.stringify(state)) as MergeJobState);
}

interface OrderedSlot {
  material: CapturedMaterialRef;
  itemProgress: ItemProgress;
}

export async function runUnitMergeJob(
  snapshot: CapturedUnitSnapshot,
  platform: JobRunnerPlatform,
  jobId = crypto.randomUUID()
): Promise<MergeJobState> {
  const state = createInitialJobState(snapshot, jobId);
  try {
    return await executeUnitMergeJob(snapshot, platform, state);
  } catch (err) {
    state.status = "error";
    state.phase = "halted";
    state.finishedAt = Date.now();
    state.errorMessage =
      err instanceof Error ? err.message : "Unexpected error during merge";
    await platform.onStateChange(cloneState(state));
    return state;
  }
}

async function executeUnitMergeJob(
  snapshot: CapturedUnitSnapshot,
  platform: JobRunnerPlatform,
  state: MergeJobState
): Promise<MergeJobState> {
  await platform.onStateChange(cloneState(state));

  // Build deterministic flat slot list: classIndex asc -> Slides, Notes, QB, QA, Assignments
  const orderedSlots: OrderedSlot[] = [];
  const itemProgressMap = new Map<string, ItemProgress>();

  state.classes.forEach((cls) => {
    cls.items.forEach((ip) => {
      itemProgressMap.set(ip.id, ip);
    });
  });

  const sortedClasses = snapshot.classes
    .slice()
    .sort((a, b) => a.classIndex - b.classIndex);

  for (const cls of sortedClasses) {
    const sortedMaterials = cls.materials
      .slice()
      .sort((a, b) => columnRank(a.column) - columnRank(b.column));

    for (const mat of sortedMaterials) {
      const ip = itemProgressMap.get(mat.id)!;
      orderedSlots.push({
        material: mat,
        itemProgress: ip,
      });
    }
  }

  if (orderedSlots.length === 0) {
    state.status = "completed";
    state.phase = "done";
    state.finishedAt = Date.now();
    await platform.onStateChange(cloneState(state));
    return state;
  }

  state.phase = "downloading";
  await platform.onStateChange(cloneState(state));

  const controller = new AbortController();
  const { signal } = controller;
  const outcomesBySlot = new Array<MaterialResolutionOutcome>(orderedSlots.length);
  let nextSlot = 0;
  let expiredOutcome: MaterialResolutionOutcome | undefined;
  let lastProgressBroadcast = 0;
  let pendingProgress = Promise.resolve();

  const notifyProgress = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressBroadcast < 200) return;
    lastProgressBroadcast = now;
    const progress = cloneState(state);
    pendingProgress = pendingProgress.then(() => platform.onStateChange(progress));
    await pendingProgress;
  };

  const downloadWorker = async () => {
    while (!signal.aborted && nextSlot < orderedSlots.length) {
      const index = nextSlot++;
      const slot = orderedSlots[index];
      slot.itemProgress.status = "fetching";
      await notifyProgress();

      const outcome = await resolveMaterialFiles(
        slot.material,
        snapshot.origin,
        platform.fetchImpl,
        signal,
        snapshot.handlerSource,
        snapshot.pageContext
      );

      if (signal.aborted) {
        slot.itemProgress.status = "pending";
        return;
      }
      if (outcome.sessionExpired) {
        expiredOutcome = outcome;
        slot.itemProgress.status = "session_expired";
        slot.itemProgress.reason = outcome.skippedReason ?? "PESU Academy session expired";
        controller.abort();
        return;
      }

      // Keep results at their original position even when a later file finishes first.
      outcomesBySlot[index] = outcome;
      state.processedItems += 1;

      if (outcome.documents.length === 0) {
        slot.itemProgress.status = "skipped";
        slot.itemProgress.reason = outcome.skippedReason ?? "Missing or unreadable file";
      } else if (outcome.documents.every((doc) => doc.kind !== "pdf")) {
        slot.itemProgress.status = "saved_ppt";
      } else {
        slot.itemProgress.status = "merged_pdf";
      }

      await notifyProgress(state.processedItems === state.totalItems);
    }
  };

  const workers = Array.from(
    { length: Math.min(PARALLEL_MATERIAL_DOWNLOADS, orderedSlots.length) },
    downloadWorker
  );
  try {
    await Promise.all(workers);
  } catch (err) {
    controller.abort();
    await Promise.allSettled(workers);
    throw err;
  }

  if (expiredOutcome) {
    state.status = "session_expired";
    state.phase = "halted";
    state.finishedAt = Date.now();
    state.outputs.debugSample = expiredOutcome.debugInfo ?? "stage=session_expired candidates=1";
    state.errorMessage = "Your PESU Academy session expired. Sign in again and retry.";
    await platform.onStateChange(cloneState(state));
    return state;
  }

  // Assemble strictly in original displayed class order + intra-class column order
  const baseFolder = buildUnitBaseFolder(snapshot.courseCode, snapshot.unitName);
  const pdfAllocator = new FilenameAllocator();
  const pptAllocator = new FilenameAllocator();

  const pdfSources: PdfMergeSource[] = [];
  const documentsToSave: Array<{
    itemId: string;
    slot: OrderedSlot;
    doc: ResolvedDocument;
    relativePath: string;
  }> = [];
  const skipped: SkippedItem[] = [];

  let debugSample: string | undefined;

  for (let i = 0; i < orderedSlots.length; i++) {
    const slot = orderedSlots[i];
    const outcome = outcomesBySlot[i];

    if (!debugSample && outcome.debugInfo) {
      debugSample = outcome.debugInfo;
    }

    if (outcome.documents.length === 0) {
      skipped.push({
        classTitle: slot.material.classTitle,
        column: slot.material.column,
        pageTitle: slot.material.pageTitle,
        reason: outcome.skippedReason ?? "Missing or unreadable file",
      });
      continue;
    }

    if (outcome.skippedReason) {
      skipped.push({
        classTitle: slot.material.classTitle,
        column: slot.material.column,
        pageTitle: slot.material.pageTitle,
        reason: outcome.skippedReason,
      });
    }

    outcome.documents.forEach((doc, subIdx) => {
      const isPdf = doc.kind === "pdf";
      const allocator = isPdf ? pdfAllocator : pptAllocator;
      const filename = allocator.allocate(doc.title, doc.extension, slot.material.classTitle);
      const relativePath = `${baseFolder}/${isPdf ? "" : "ppt/"}${filename}`;
      const itemId = `${slot.material.id}#${subIdx}`;
      documentsToSave.push({ itemId, slot, doc, relativePath });

      if (isPdf) {
        pdfSources.push({
          itemId,
          classIndex: slot.material.classIndex,
          classTitle: slot.material.classTitle,
          pageTitle: doc.title,
          bytes: doc.bytes,
        });
      }
    });
  }

  state.phase = "merging";
  await platform.onStateChange(cloneState(state));

  const mergeResult = await mergeCoursePdfs(pdfSources, {
    title: `${snapshot.courseCode} ${snapshot.unitName}`,
    subject: snapshot.courseTitle,
  });

  const failedSet = new Map<string, string>();
  for (const failed of mergeResult.failedItems) {
    failedSet.set(failed.itemId, failed.reason);
  }
  const mergedStatsMap = new Map<
    string,
    { pageCount: number; startPageNumber: number }
  >();
  for (const m of mergeResult.mergedItems) {
    mergedStatsMap.set(m.itemId, {
      pageCount: m.pageCount,
      startPageNumber: m.startPageNumber,
    });
  }

  state.phase = "saving";
  state.outputs.debugSample = debugSample;
  state.outputs.skipped = skipped;
  await platform.onStateChange(cloneState(state));

  const useZipBundle = snapshot.saveMode === "zip";
  const zipEntries: ZipEntryInput[] = [];
  const toZipInnerPath = (relPath: string) =>
    relPath.startsWith(`${baseFolder}/`)
      ? relPath.slice(baseFolder.length + 1)
      : relPath;

  // Save original files in the same order they were downloaded.
  const individualPdfPaths: string[] = [];
  const pptPaths: string[] = [];
  for (const entry of documentsToSave) {
    const progress = entry.slot.itemProgress;
    const failReason = failedSet.get(entry.itemId);
    if (failReason) {
      if (!progress.savedRelativePath) {
        progress.status = "skipped";
        progress.reason = failReason;
      }
      skipped.push({
        classTitle: entry.slot.material.classTitle,
        column: entry.slot.material.column,
        pageTitle: entry.doc.title,
        reason: failReason,
      });
      continue;
    }

    if (useZipBundle) {
      zipEntries.push({
        path: toZipInnerPath(entry.relativePath),
        bytes: entry.doc.bytes,
      });
    } else {
      await platform.saveFile({
        bytes: entry.doc.bytes,
        mimeType: entry.doc.mimeType,
        relativePath: entry.relativePath,
      });
    }
    if (entry.doc.kind === "pdf") {
      individualPdfPaths.push(entry.relativePath);
      progress.status = "merged_pdf";
      progress.savedRelativePath = entry.relativePath;
      progress.reason = undefined;
      const stats = mergedStatsMap.get(entry.itemId);
      if (stats) {
        progress.pageCount = (progress.pageCount ?? 0) + stats.pageCount;
      }
    } else {
      pptPaths.push(entry.relativePath);
      if (progress.status !== "merged_pdf" || !progress.savedRelativePath) {
        progress.status = "saved_ppt";
        progress.savedRelativePath = entry.relativePath;
        progress.reason = undefined;
      }
    }
  }

  // Record first merged page number per class for UI feedback
  const bookmarkByClass = new Map<number, number>();
  for (const bm of mergeResult.bookmarks) {
    bookmarkByClass.set(bm.classIndex, bm.pageNumber);
  }
  for (const cls of state.classes) {
    cls.firstMergedPageNumber = bookmarkByClass.get(cls.classIndex);
  }

  // Save combined unit PDF if at least one page was merged
  let combinedPdfPath: string | undefined;
  if (mergeResult.totalPages > 0) {
    const combinedFilename = buildCombinedPdfFilename(
      snapshot.courseCode,
      snapshot.unitName
    );
    combinedPdfPath = `${baseFolder}/${combinedFilename}`;
    if (useZipBundle) {
      zipEntries.push({
        path: combinedFilename,
        bytes: mergeResult.bytes,
      });
    } else {
      await platform.saveFile({
        bytes: mergeResult.bytes,
        mimeType: "application/pdf",
        relativePath: combinedPdfPath,
      });
    }
  }

  let zipArchivePath: string | undefined;
  if (useZipBundle && zipEntries.length > 0) {
    const safeCourse = sanitizeSegment(snapshot.courseCode, "Course")
      .slice(0, 32)
      .trim();
    const safeUnit = sanitizeSegment(snapshot.unitName, "Unit")
      .slice(0, 48)
      .trim();
    zipArchivePath = `CourseMerge/${safeCourse}_${safeUnit}.zip`;
    const zipBytes = buildStoreZip(zipEntries);
    await platform.saveFile({
      bytes: zipBytes,
      mimeType: "application/zip",
      relativePath: zipArchivePath,
    });
  }

  state.outputs = {
    combinedPdfPath,
    zipArchivePath,
    combinedPageCount: mergeResult.totalPages,
    bookmarkCount: mergeResult.bookmarks.length,
    individualPdfPaths,
    pptPaths,
    skipped,
    debugSample,
  };
  state.status = "completed";
  state.phase = "done";
  state.finishedAt = Date.now();
  await platform.onStateChange(cloneState(state));

  return state;
}
