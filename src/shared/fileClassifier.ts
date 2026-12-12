export type DetectedFileKind =
  | "pdf"
  | "ppt"
  | "pptx"
  | "html_fragment"
  | "session_expired"
  | "unknown";

export interface ClassificationResult {
  kind: DetectedFileKind;
  extension?: ".pdf" | ".ppt" | ".pptx";
  mimeType?: string;
  filenameFromHeader?: string;
  reason?: string;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // .ppt / legacy Office
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // .pptx / .zip

function startsWithBytes(bytes: Uint8Array, prefix: number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function asciiPreview(bytes: Uint8Array, maxBytes = 4096): string {
  const slice = bytes.subarray(0, Math.min(bytes.length, maxBytes));
  let out = "";
  for (let i = 0; i < slice.length; i++) {
    const code = slice[i];
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function bytesContainAscii(bytes: Uint8Array, needle: string): boolean {
  const maxCheck = Math.min(bytes.length, 65536);
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, maxCheck));
  return text.includes(needle);
}

export function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const utfMatch = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (utfMatch?.[1]) {
    try {
      return decodeURIComponent(utfMatch[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return utfMatch[1].trim();
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(header);
  const raw = plainMatch?.[1] ?? plainMatch?.[2];
  return raw ? raw.trim().replace(/^["']|["']$/g, "") : undefined;
}

export function looksLikeLoginPage(htmlText: string, finalUrl?: string): boolean {
  const path = finalUrl && URL.canParse(finalUrl) ? new URL(finalUrl).pathname : "";
  const loginPath = /\/(?:login|j_spring_security_check|sessionexpired|authenticate)(?:\.(?:do|html?|jsp))?(?:[\/;]|$)/i;
  if (loginPath.test(path)) {
    return true;
  }

  // Strip inline scripts & styles so JS timeout handlers do not trigger false positives
  const visibleHtml = htmlText
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, " ")
    .replace(/<style\b[\s\S]*?(?:<\/style\s*>|$)/gi, " ")
    .toLowerCase();

  const hasSpringLoginForm =
    /<form\b[^>]*\baction\s*=\s*["'][^"']*j_spring_security_check/.test(visibleHtml) ||
    (/<input\b[^>]*\bname\s*=\s*["']j_username["']/.test(visibleHtml) &&
      /<input\b[^>]*\bname\s*=\s*["']j_password["']/.test(visibleHtml));
  if (hasSpringLoginForm) return true;

  // Course fragments can mention login or session timeouts as lesson content.
  if (
    visibleHtml.includes("referencemeterials") ||
    visibleHtml.includes("downloadslide") ||
    visibleHtml.includes("courselistunit")
  ) {
    return false;
  }

  const hasLoginForm =
    /<form\b[^>]*>/i.test(visibleHtml) &&
    (visibleHtml.includes('type="password"') || visibleHtml.includes("type='password'")) &&
    !visibleHtml.includes("changepassword") &&
    !visibleHtml.includes("oldpassword");

  if (hasLoginForm) {
    return true;
  }

  const plainText = visibleHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  return /\b(?:session (?:has )?(?:expired|timed out)|please (?:log\s?in|sign in) to continue)\b/.test(plainText);
}

export function classifyResponseBytes(params: {
  bytes: Uint8Array;
  status: number;
  contentType: string | null;
  contentDisposition: string | null;
  finalUrl: string;
  portalOrigin: string;
  isCourseRequest?: boolean;
}): ClassificationResult {
  const { bytes, status, contentType, contentDisposition, finalUrl, portalOrigin, isCourseRequest } =
    params;
  const filenameFromHeader = parseContentDispositionFilename(contentDisposition);
  const ct = (contentType ?? "").toLowerCase();
  const nameHint = (filenameFromHeader ?? finalUrl).toLowerCase();

  const fromPortal = URL.canParse(finalUrl) && new URL(finalUrl).origin === portalOrigin;
  const preview = asciiPreview(bytes);
  const trimmedLower = preview.trimStart().toLowerCase();
  const isHtml =
    ct.includes("text/html") ||
    ct.includes("application/xhtml+xml") ||
    /^<(?:!doctype|html|head|body|div|table|script|form)\b/.test(trimmedLower);
  const loginResponse =
    fromPortal &&
    looksLikeLoginPage(
      isHtml || ct.startsWith("text/plain") ? new TextDecoder().decode(bytes) : "",
      finalUrl
    );

  if (loginResponse || (fromPortal && isCourseRequest && status === 401)) {
    return {
      kind: "session_expired",
      filenameFromHeader,
      reason: `PESU Academy requires sign-in (HTTP ${status})`,
    };
  }

  if (status >= 400) {
    return {
      kind: "unknown",
      filenameFromHeader,
      reason: `HTTP ${status} while downloading file`,
    };
  }

  if (startsWithBytes(bytes, PDF_MAGIC)) {
    return {
      kind: "pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
      filenameFromHeader,
    };
  }

  if (startsWithBytes(bytes, ZIP_MAGIC)) {
    if (
      bytesContainAscii(bytes, "ppt/") ||
      ct.includes("presentationml") ||
      nameHint.endsWith(".pptx")
    ) {
      return {
        kind: "pptx",
        extension: ".pptx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        filenameFromHeader,
      };
    }
  }

  if (startsWithBytes(bytes, OLE_MAGIC)) {
    if (
      ct.includes("ms-powerpoint") ||
      ct.includes("powerpoint") ||
      nameHint.endsWith(".ppt") ||
      bytesContainAscii(bytes, "PowerPoint Document")
    ) {
      return {
        kind: "ppt",
        extension: ".ppt",
        mimeType: "application/vnd.ms-powerpoint",
        filenameFromHeader,
      };
    }
  }

  if (isHtml) {
    return {
      kind: "html_fragment",
      filenameFromHeader,
    };
  }

  return {
    kind: "unknown",
    filenameFromHeader,
    reason: `Unsupported or unreadable file format (${ct || "unknown content type"})`,
  };
}
