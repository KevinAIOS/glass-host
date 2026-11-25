/** Host-only causal metadata. Never inserted into a developer signal or model prompt. */
export type CodeAudioTrace = {sessionId: string; runId: string; outputId: string; traceIds: string[]}
const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)
export function guardianTraceIds(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return []
  const ids = (value as {trace_ids?: unknown}).trace_ids
  return Array.isArray(ids) ? [...new Set(ids.filter(safeId))].slice(0, 64) : []
}
export function codeAudioTrace(slug: string, outputRef: string, diagnostic: unknown): CodeAudioTrace | undefined {
  const traceIds = guardianTraceIds(diagnostic)
  if (!safeId(slug) || !safeId(outputRef) || !traceIds.length) return undefined
  return {sessionId: `code:${slug}`, runId: `code:${outputRef}`, outputId: outputRef, traceIds}
}
