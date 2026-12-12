export const MATERIAL_COLUMNS = [
  "Slides",
  "Notes",
  "QB",
  "QA",
  "Assignments",
] as const;

export type MaterialColumn = (typeof MATERIAL_COLUMNS)[number];

export type SaveMode = "zip" | "separate";

export interface MaterialActionHint {
  kind: "direct" | "pesu-detail" | "onclick-js";
  url?: string;
  rawOnclick?: string;
  /** Parsed arguments from PESU onclick handlers like loadCourseContent(...) */
  args?: string[];
}

export interface CapturedMaterialRef {
  id: string;
  classIndex: number;
  classTitle: string;
  column: MaterialColumn;
  columnOrder: number;
  /** Title as shown on the portal page for filename & summary */
  pageTitle: string;
  action: MaterialActionHint;
}

export interface CapturedClassEntry {
  classIndex: number;
  classTitle: string;
  materials: CapturedMaterialRef[];
}

export interface CapturedUnitSnapshot {
  origin: string;
  pageUrl: string;
  courseCode: string;
  courseTitle: string;
  unitName: string;
  selectedColumns: MaterialColumn[];
  saveMode?: SaveMode;
  classes: CapturedClassEntry[];
  /** Optional debug snapshot of detected unit tabs when unit detection falls back */
  unitTabsDebug?: string;
  /** Optional source of the page's handleclasscoursecontentunit JS function */
  handlerSource?: string;
  pageContext?: {
    documentBaseUrl?: string;
    menuId?: string;
    subType?: string;
    secondaryHandlers?: string;
    secondaryHandlerMap?: Record<string, string>;
  };
}

export type ItemOutcomeStatus =
  | "pending"
  | "fetching"
  | "merged_pdf"
  | "saved_ppt"
  | "skipped"
  | "session_expired";

export interface ItemProgress {
  id: string;
  classIndex: number;
  classTitle: string;
  column: MaterialColumn;
  columnOrder: number;
  pageTitle: string;
  status: ItemOutcomeStatus;
  savedRelativePath?: string;
  pageCount?: number;
  reason?: string;
}

export interface SkippedItem {
  classTitle: string;
  column: MaterialColumn;
  pageTitle: string;
  reason: string;
}

export interface ClassProgress {
  classIndex: number;
  classTitle: string;
  items: ItemProgress[];
  firstMergedPageNumber?: number;
}

export type JobStatus =
  | "idle"
  | "running"
  | "completed"
  | "session_expired"
  | "error";

export type JobPhase =
  | "resolving"
  | "downloading"
  | "merging"
  | "saving"
  | "done"
  | "halted";

export interface MergeJobOutputs {
  combinedPdfPath?: string;
  zipArchivePath?: string;
  combinedPageCount: number;
  bookmarkCount: number;
  individualPdfPaths: string[];
  pptPaths: string[];
  skipped: SkippedItem[];
  debugSample?: string;
}

export interface MergeJobState {
  jobId: string;
  status: JobStatus;
  phase: JobPhase;
  startedAt: number;
  finishedAt?: number;
  origin: string;
  loginUrl: string;
  courseCode: string;
  courseTitle: string;
  unitName: string;
  selectedColumns: MaterialColumn[];
  totalItems: number;
  processedItems: number;
  classes: ClassProgress[];
  outputs: MergeJobOutputs;
  errorMessage?: string;
}

export type RuntimeMessage =
  | {
      type: "COURSEMERGE_START_RUN";
      snapshot: CapturedUnitSnapshot;
    }
  | {
      type: "COURSEMERGE_START_FROM_POPUP";
      tabId: number;
      selectedColumns: MaterialColumn[];
      saveMode?: SaveMode;
    }
  | {
      type: "COURSEMERGE_GET_JOB_STATE";
    }
  | {
      type: "COURSEMERGE_CLEAR_JOB_STATE";
    }
  | {
      type: "COURSEMERGE_INSPECT_PAGE";
      selectedColumns?: MaterialColumn[];
    }
  | {
      type: "COURSEMERGE_JOB_UPDATED";
      job: MergeJobState;
    }
  | {
      type: "COURSEMERGE_OFFSCREEN_APPEND_CHUNK";
      requestId: string;
      bytesBase64: string;
    }
  | {
      type: "COURSEMERGE_OFFSCREEN_SAVE";
      requestId: string;
      mimeType: string;
      relativePath: string;
      byteLength: number;
    }
  | {
      type: "COURSEMERGE_OFFSCREEN_DISCARD";
      requestId: string;
    }
  | {
      type: "COURSEMERGE_OFFSCREEN_REVOKE_BLOB";
      blobUrl: string;
    }
  | {
      type: "COURSEMERGE_TAB_FETCH";
      url: string;
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    };
