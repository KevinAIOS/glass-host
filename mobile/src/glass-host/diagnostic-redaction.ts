const sensitive = /password|secret|token|authorization|cookie|credential|headers|attachment|transcript|base64|payload|^body$|^text$|^path$|^uri$|^url$|^destination$/i
/** Diagnostics contain counters and state, never transport credentials or captured content. */
export function redactDiagnostics(value: unknown, depth = 0): unknown {
  if (depth > 7) return "[truncated]"
  if (typeof value === "string") {
    if (value.length > 64000) return "[omitted]"
    if (/^\s*[\[{]/.test(value)) {
      try { return redactDiagnostics(JSON.parse(value), depth + 1) } catch {}
    }
    return value
      .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[credential]")
      .replace(/(?:https?|wss?|rtmps?|srt|file):\/\/[^\s"<>]+/gi, "[address]")
      .replace(/(?:\/(?:data|storage|sdcard|Users|private|var|home|tmp))\/[^\s"<>]*/g, "[path]")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, "[credential]")
      .slice(0, 512)
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (value === null || typeof value === "boolean") return value
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactDiagnostics(v, depth + 1))
  if (!value || typeof value !== "object") return null
  return Object.fromEntries(Object.entries(value).slice(0, 100)
    .filter(([key]) => !sensitive.test(key))
    .map(([key, v]) => [key.slice(0, 120), redactDiagnostics(v, depth + 1)]))
}
