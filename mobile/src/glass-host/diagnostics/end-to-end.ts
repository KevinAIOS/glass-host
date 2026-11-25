import {traceDuration, type TracePoint} from "./realtime-trace"

export type EndToEndTiming = {
  inputKind: "speech_end" | "target_frame"
  inputId: string
  outputId: string
  start: TracePoint
  end: TracePoint
  durationMs: number
  endpointMs: number | null
  basis: "last_vad_positive_chunk_read_completion" | "frame_callback"
  playback: "software_content_head" | "media_player_progress"
}
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const id = (value: unknown): string | null => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value) ? value : null
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

/** Exact native associations only. No server/device subtraction, nearest-time joins or wall-clock estimates. */
export function parseEndToEndTimings(raw: string, sessionId: string, knownRunIds: readonly string[]): Map<string, EndToEndTiming> {
  const result = new Map<string, EndToEndTiming>()
  if (!raw || raw.length > 2_000_000) return result
  let parsed: unknown
  try {parsed = JSON.parse(raw)} catch {return result}
  const rows = Array.isArray(parsed) ? parsed : record(parsed)?.events
  if (!Array.isArray(rows)) return result
  const runs = new Set(knownRunIds)
  type Entry = {row: Record<string, unknown>; point: TracePoint; runId: string}
  const entries: Entry[] = []
  for (const value of rows.slice(-512)) {
    const row = record(value)
    if (!row || row.clock !== "android_elapsed_realtime_ms" || row.session_id !== sessionId) continue
    const runId = id(row.run_id), pid = integer(row.pid), generation = integer(row.clockGeneration), at = integer(row.monotonicMs)
    if (!runId || !runs.has(runId) || !pid || generation === null || at === null) continue
    entries.push({row, runId, point: {clock: "android_monotonic", pid, generation, at}})
  }
  for (const runId of runs) {
    let inputs = entries.filter(entry => entry.runId === runId && entry.row.event === "utterance_final_timing" &&
      entry.row.speechEndBasis === "last_vad_positive_chunk_read_completion" && id(entry.row.utteranceId))
    let inputKind: EndToEndTiming["inputKind"] = "speech_end"
    let basis: EndToEndTiming["basis"] = "last_vad_positive_chunk_read_completion"
    let endpointMs: number | null = null
    let inputId = ""
    let start: TracePoint
    if (inputs.length) {
      const identities = new Set(inputs.map(entry => `${entry.point.pid}:${entry.point.generation}:${entry.row.utteranceId}`))
      if (identities.size !== 1) continue
      const starts = new Set(inputs.map(entry => integer(entry.row.lastSpeechChunkReadCompletedMonotonicMs)))
      if (starts.size !== 1 || starts.has(null)) continue
      const input = inputs[0], startAt = integer(input.row.lastSpeechChunkReadCompletedMonotonicMs)!
      const endpointAt = integer(input.row.endpointDecisionMonotonicMs)
      if (endpointAt === null || startAt <= 0 || endpointAt < startAt || endpointAt > input.point.at) continue
      start = {...input.point, at: startAt}
      inputId = String(input.row.utteranceId)
      endpointMs = endpointAt - startAt
    } else {
      inputs = entries.filter(entry => entry.runId === runId && entry.row.event === "target_frame_timing" && id(entry.row.trace_id) &&
        entry.row.frameTimestampBasis === "native_mark_on_js_callback_not_sensor_capture" && integer(entry.row.frameCallbackMonotonicMs) !== null)
      if (!inputs.length) continue
      // One run may consume several confirmed frames. Display its earliest causal input,
      // never a frame selected merely because its timestamp is near the output.
      const clocks = new Set(inputs.map(entry => `${entry.point.pid}:${entry.point.generation}`))
      if (clocks.size !== 1) continue
      const byId = new Map<string, number>()
      let conflict = false
      for (const input of inputs) {
        const at = integer(input.row.frameCallbackMonotonicMs)!
        const key = String(input.row.trace_id)
        if (at <= 0 || at > input.point.at || (byId.has(key) && byId.get(key) !== at)) conflict = true
        byId.set(key, at)
      }
      if (conflict) continue
      const input = [...inputs].sort((a, b) => Number(a.row.frameCallbackMonotonicMs) - Number(b.row.frameCallbackMonotonicMs))[0]
      start = {...input.point, at: Number(input.row.frameCallbackMonotonicMs)}
      inputId = String(input.row.trace_id)
      inputKind = "target_frame"; basis = "frame_callback"
    }
    const heads = entries.filter(entry => entry.runId === runId && entry.row.isAck === false && id(entry.row.output_id) &&
      ["first_content_head_advanced", "segment_content_head_advanced", "selected_audio_progress"].includes(String(entry.row.event)))
      .map(entry => ({entry, at: integer(entry.row.event === "selected_audio_progress" ? entry.row.selectedAudioProgressMonotonicMs :
        entry.row.event === "segment_content_head_advanced" ? entry.row.segmentContentHeadAdvancedMonotonicMs : entry.row.firstContentHeadAdvancedMonotonicMs)}))
      .filter(({entry, at}) => at !== null && at > 0 && at <= entry.point.at && traceDuration(start, {...entry.point, at}) !== null)
      .sort((a, b) => a.at! - b.at!)
    const head = heads[0]
    if (!head) continue
    const end = {...head.entry.point, at: head.at!}
    result.set(runId, {inputKind, inputId, outputId: String(head.entry.row.output_id),
      start, end, durationMs: traceDuration(start, end)!, endpointMs,
      basis, playback: head.entry.row.event === "selected_audio_progress" ? "media_player_progress" : "software_content_head"})
  }
  return result
}

/** Synthetic code groups are explicitly separate from real Runtime sessions/runs. */
export function nativeCodeGroups(raw: string): Array<{id: string; title: string; runIds: string[]}> {
  if (!raw || raw.length > 2_000_000) return []
  let parsed: unknown
  try {parsed = JSON.parse(raw)} catch {return []}
  const rows = Array.isArray(parsed) ? parsed : record(parsed)?.events
  if (!Array.isArray(rows)) return []
  const groups = new Map<string, Set<string>>()
  for (const value of rows.slice(-512)) {
    const row = record(value), sessionId = row?.session_id, runId = row?.run_id
    if (!row || !id(sessionId)?.startsWith("code:") || !id(runId)?.startsWith("code:")) continue
    const group = groups.get(String(sessionId)) ?? new Set<string>()
    group.add(String(runId)); groups.set(String(sessionId), group)
  }
  return [...groups].map(([id, runs]) => ({id, title: `代码守护诊断 · ${id.slice(5)}`, runIds: [...runs]}))
}
