const DIAGNOSTIC_PARAM_RE = /^(actionType|controllerMode|type|subType|classNo)$/i;

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Keep the endpoint and a small set of numeric routing parameters for diagnostics.
 */
export function redactUrlForDebug(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "<url>";
    const cleanPath = parsed.pathname
      .replace(/;[^/]*/g, "")
      .replace(UUID_RE, "<uuid>")
      .replace(/\/\d{4,}/g, "/<id>");

    const diagnosticParams = new URLSearchParams();
    parsed.searchParams.forEach((value, key) => {
      if (DIAGNOSTIC_PARAM_RE.test(key) && /^\d{1,5}$/.test(value)) {
        diagnosticParams.set(key, value);
      }
    });

    const qs = diagnosticParams.toString();
    return `${parsed.origin}${cleanPath}${qs ? `?${qs}` : ""}`;
  } catch {
    return "<url>";
  }
}
