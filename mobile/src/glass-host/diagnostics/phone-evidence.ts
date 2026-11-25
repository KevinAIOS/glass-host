import type {LocalTraceTiming, TracePoint} from "./realtime-trace"

export type PhoneKnownOutput = {output_id: string; run_id: string; session_id: string}
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const integer = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
const id = (value: unknown): string | null => typeof value === "string" &&
  /^[A-Za-z0-9_.:-]{1,160}$/.test(value) && !/(?:sk-|bearer|secret|api[_-]?key)/i.test(value) ? value : null
const firstTime = (row: Record<string, unknown>, names: string[]): number | null => {
  for (const name of names) {
    const value = integer(row[name])
    // Native request/head fields use zero as an unset sentinel.
    if (value !== null && value > 0) return value
  }
  return null
}

/**
 * Reads the bounded native snapshot only. A player head is software evidence, not an acoustic callback.
 * No time-window, playback token, transcript or route can establish a Run association.
 */
export function parsePhoneEvidence(raw: string, sessionId: string, knownOutputs: readonly PhoneKnownOutput[]): LocalTraceTiming[] {
  if (!raw || raw.length > 2_000_000 || !sessionId) return []
  let parsed: unknown
  try {parsed = JSON.parse(raw)} catch {return []}
  const rows: unknown = Array.isArray(parsed) ? parsed : object(parsed)?.events
  if (!Array.isArray(rows)) return []
  const result: LocalTraceTiming[] = []
  const seen = new Set<string>()
  for (const [index, value] of rows.slice(-512).entries()) {
    const row = object(value)
    if (!row || row.clock !== "android_elapsed_realtime_ms") continue
    const pid = integer(row.pid)
    const monotonicMs = integer(row.monotonicMs)
    const stage = typeof row.event === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(row.event) && id(row.event) ? row.event : null
    if (pid === null || pid === 0 || monotonicMs === null || !stage) continue
    const generation = row.clockGeneration !== undefined ? integer(row.clockGeneration) : row.generation === undefined ? 0 : integer(row.generation)
    if (generation === null) continue
    // SystemClock.elapsedRealtime is process-lifetime compatible. Missing native generation
    // is diagnosis-only 0: intervals are built from ONE row, with a unique row operation id,
    // so no operations or generations are paired merely because their pid/clock matches.
    const point: TracePoint = {clock: "android_monotonic", at: monotonicMs, pid, generation}
    const outputId = id(row.output_id) ?? id(row.outputId)
    const rowSession = typeof row.session_id === "string" ? row.session_id :
      typeof row.sessionId === "string" ? row.sessionId : sessionId
    if (rowSession !== sessionId) continue
    const matches = outputId && rowSession === sessionId ? knownOutputs.filter(output =>
      output.output_id === outputId && output.session_id === sessionId) : []
    const runIds = new Set(matches.map(output => output.run_id).filter(Boolean))
    const runId = runIds.size === 1 ? [...runIds][0] : null
    const request = firstTime(row, ["speechRequestStartedMonotonicMs", "requestStartedMono"])
    const head = firstTime(row, ["segmentContentHeadAdvancedMonotonicMs", "selectedAudioProgressMonotonicMs", "firstContentHeadAdvancedMonotonicMs", "firstHeadMono"])
    const signature = JSON.stringify([pid, generation, monotonicMs, stage, outputId, request, head])
    if (seen.has(signature)) continue
    seen.add(signature)
    // IDs never contain native playbackToken, request content, output text, URLs or credentials.
    const operationId = `phone:${pid}:${generation}:${monotonicMs}:${index}`
    const ack = typeof row.isAck === "boolean" ? row.isAck : typeof row.is_ack === "boolean" ? row.is_ack : undefined
    const audioRole: "ack" | "body" | undefined = ack === true ? "ack" : ack === false && runId ? "body" : undefined
    const base = {sessionId, runId, stage, kind: "audio" as const, operationId, audioRole, physicalPlayback: false}
    result.push({...base, id: `${operationId}:event`, phase: "received", point})
    // These endpoints were emitted together for the exact native request in this row.
    // Never combine one row's request timestamp with another row's playback-head event.
    if (request !== null && head !== null && request <= head && head <= monotonicMs) {
      result.push({...base, id: `${operationId}:request`, phase: "started", point: {...point, at: request}})
      result.push({...base, id: `${operationId}:head`, phase: "completed", point: {...point, at: head}})
    }
  }
  return result
}
