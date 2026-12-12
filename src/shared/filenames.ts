const INVALID_PATH_CHARS = /[<>:"/\\|?*\x00-\x1F]/g;

export function sanitizeSegment(input: string, fallback = "Untitled"): string {
  const cleaned = input
    .replace(INVALID_PATH_CHARS, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();

  if (!cleaned) return fallback;
  return cleaned.slice(0, 96).replace(/[. ]+$/g, "") || fallback;
}

export class FilenameAllocator {
  private readonly usedLower = new Set<string>();

  /**
   * Allocates a unique filename inside a directory using the item's page title,
   * appending " (2)", " (3)", ... only when an earlier file claimed the exact name.
   */
  allocate(rawTitle: string, extensionWithDot: string, fallback = "Material"): string {
    const ext = extensionWithDot.startsWith(".")
      ? extensionWithDot.toLowerCase()
      : `.${extensionWithDot.toLowerCase()}`;

    const base = sanitizeSegment(stripExtension(rawTitle, ext), fallback);
    let candidate = `${base}${ext}`;
    let counter = 2;

    while (this.usedLower.has(candidate.toLowerCase())) {
      candidate = `${base} (${counter})${ext}`;
      counter += 1;
    }

    this.usedLower.add(candidate.toLowerCase());
    return candidate;
  }
}

function stripExtension(title: string, targetExt: string): string {
  const trimmed = title.trim();
  if (trimmed.toLowerCase().endsWith(targetExt)) {
    return trimmed.slice(0, -targetExt.length);
  }
  return trimmed.replace(/\.(pdf|pptx|ppt)$/i, "");
}

export function buildUnitBaseFolder(courseCode: string, unitName: string): string {
  const safeCourse = sanitizeSegment(courseCode, "Course").slice(0, 32).trim();
  const safeUnit = sanitizeSegment(unitName, "Unit").slice(0, 48).trim();
  return `CourseMerge/${safeCourse}/${safeUnit}`;
}

export function buildCombinedPdfFilename(courseCode: string, unitName: string): string {
  const safeCourse = sanitizeSegment(courseCode, "Course").slice(0, 32).trim();
  const safeUnit = sanitizeSegment(unitName, "Unit").slice(0, 48).trim();
  return `${safeCourse}_${safeUnit}_Combined.pdf`;
}
