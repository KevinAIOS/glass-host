/** Read-only projection of the existing owned-session trace endpoint. No raw payload is exposed. */
export type Metric = {milliseconds: number | null; basis: string; missingReason: string | null; start?: number; end?: number; clockKey?: string}
export type ConversationMetric = Metric
export type ConversationReply = {id: string; runId: string | null; text: string; firstTextAt: string | null}
export type ConversationTurn = {
  id: string; at: string | null; text: string; replies: ConversationReply[]
  status: "answered" | "waiting" | "failed"
  total: ConversationMetric
  stages: Record<"asr" | "submission" | "serverAdmission" | "dispatchToFirstText" | "serverFirstText" | "voice" | "activitySnapshot" | "sentenceBuffer", ConversationMetric>
  asrSource: "local" | "cloud" | "local_fallback" | "unknown"
  missing: string[]
  guardianLoad: {enabled: boolean | null; conditions: number | null}
}
export type GuardianStage = "frameToOutput" | "frameToSubmit" | "localClip" | "serverAdmission" | "confirmation" | "dispatchToFirstText" | "preparation" | "outputToPreparation" | "phonePreparation" | "commitWait" | "preparationToPlayer" | "playerStart"
export type GuardianStages = Record<GuardianStage, ConversationMetric>
export type ConversationGuardian = {
  id: string; runIds: string[]; outputIds: string[]; replies: ConversationReply[]; total: ConversationMetric
  hasFrame: boolean; hasConfirmation: boolean; hasPlayback: boolean; missing: string[]; stages?: GuardianStages
}
export type ConversationData = {sessionId: string; turns: ConversationTurn[]; guardians: ConversationGuardian[]; warnings: string[]}
type Row = Record<string, unknown>
type NativePoint = {row: Row; fields: Row; clockId: string; at: number; outputId: string | null}
const object = (v: unknown): Row | null => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Row : null
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const identifier = (v: unknown): string | null => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(v) ? v : null
const number = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null
const text = (v: unknown): string => typeof v === "string" ? v.slice(0, 100_000) : ""
const date = (v: unknown): string | null => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v)) ? v : null
const ids = (v: unknown): string[] => [...new Set(list(v).map(identifier).filter((v): v is string => v !== null))].slice(0, 100)
const tokens = (v: unknown): string[] => list(v).filter((v): v is string => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(v)).slice(0, 100)
const metric = (milliseconds: number | null, basis: string, reason = "missing_evidence"): ConversationMetric => ({milliseconds, basis, missingReason: milliseconds === null ? reason : null})
const span = (start: unknown, end: unknown): number | null => {
  const a = number(start), b = number(end)
  return a !== null && b !== null && b >= a ? b - a : null
}
const unique = <T>(values: T[]): T[] => [...new Set(values)]
function nativeMetric(start: unknown, end: unknown, clockId: string, basis: string, ceiling?: number): Metric {
  const duration = span(start, end)
  if (duration === null || (ceiling !== undefined && Number(end) > ceiling)) return metric(null, basis)
  return {...metric(duration, basis), start: Number(start), end: Number(end), clockKey: `android:${clockId}`}
}


function replies(value: unknown): ConversationReply[] {
  const result = new Map<string, ConversationReply>()
  for (const item of list(value).slice(0, 100)) {
    const row = object(item), id = identifier(row?.output_id)
    if (!row || !id || (row.visibility !== undefined && row.visibility !== "public")) continue
    if (!result.has(id)) result.set(id, {id, runId: identifier(row.run_id), text: text(row.text), firstTextAt: date(row.first_text_at)})
  }
  return [...result.values()]
}
function nativePoints(value: unknown): NativePoint[] {
  const result: NativePoint[] = []
  const seen = new Set<string>()
  for (const item of list(value).slice(0, 1000)) {
    const row = object(item), fields = object(row?.fields), clockId = identifier(row?.clock_id), at = number(row?.monotonic_ms)
    if (!row || !fields || row.clock !== "android_elapsed_realtime_ms" || !clockId || at === null) continue
    const id = identifier(row.event_id)
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    result.push({row, fields, clockId, at, outputId: identifier(row.output_id)})
  }
  return result
}
function inputPoint(points: NativePoint[], messageId: string): NativePoint | null {
  const bindings = points.filter(p => p.row.client_message_id === messageId && p.row.utterance_id)
  const inputs = points.filter(p => p.fields.stage === "utterance_final_timing" && (!p.row.client_message_id || p.row.client_message_id === messageId) && (
    p.row.client_message_id === messageId || bindings.some(b => b.clockId === p.clockId && b.row.utterance_id === p.row.utterance_id)))
  const valid = inputs.filter(p => number(p.fields.last_speech_read_completed_ms) !== null &&
    span(p.fields.last_speech_read_completed_ms, p.at) !== null)
  const identities = unique(valid.map(p => `${p.clockId}:${String(p.row.utterance_id)}:${String(p.fields.last_speech_read_completed_ms)}`))
  return identities.length === 1 ? valid[0] : null
}
function playbackPoint(points: NativePoint[], outputIds: string[], preferred?: string, clockId?: string): NativePoint | null {
  const candidates = points.filter(p => p.outputId && outputIds.includes(p.outputId) && (!preferred || p.outputId === preferred) && p.fields.is_ack === false && (!clockId || p.clockId === clockId) &&
    ["first_content_head_advanced", "segment_content_head_advanced", "selected_audio_progress"].includes(String(p.fields.stage)))
  if (unique(candidates.map(p => p.clockId)).length !== 1) return null
  return candidates.sort((a, b) => a.at - b.at)[0] ?? null
}
function totalTiming(raw: unknown, outputIds: string[]): ConversationMetric {
  const row = object(raw), start = number(row?.start_monotonic_ms), end = number(row?.end_monotonic_ms), duration = number(row?.duration_ms)
  if (!row || row.status !== "measured") return metric(null, "phone_speech_end_to_playback", identifier(row?.status) ?? "missing_evidence")
  if (row.clock !== "android_elapsed_realtime_ms" || !identifier(row.clock_id) ||
    row.basis !== "last_speech_read_completed_to_phone_playback_progress" || !outputIds.includes(String(row.output_id)) ||
    start === null || end === null || duration === null || end < start || Math.abs(end - start - duration) > 1) {
    return metric(null, "phone_speech_end_to_playback", "inconsistent_clock_or_output_evidence")
  }
  return {...metric(duration, "phone_speech_end_to_playback_excludes_bluetooth_transport_and_acoustics"), start, end, clockKey: `android:${String(row.clock_id)}`}
}
function turn(raw: Row): ConversationTurn | null {
  const id = identifier(raw.client_message_id)
  if (!id) return null
  const outputs = replies(raw.outputs), outputIds = outputs.map(o => o.id), points = nativePoints(raw.phone_stages)
  const input = inputPoint(points, id), endToEnd = object(raw.phone_end_to_end)
  const playback = playbackPoint(points, outputIds, identifier(endToEnd?.output_id) ?? undefined, identifier(endToEnd?.clock_id) ?? undefined)
  const d = object(raw.durations) ?? {}
  const admission = [d.input_to_job_queued_ms, d.scheduler_queue_ms, d.started_to_dispatch_ms].map(number)
  const submission = list(raw.phone_stages).map(object).filter((p): p is Row => !!p && p.event === "phone.input.stage" && p.client_message_id === id)
    .map(p => object(p.fields)).find(p => p?.phase === "completed" && ["run_submit", "activity_submit"].includes(String(p.stage)))
  const guardian = object(raw.guardian_load)
  const load = list(guardian?.observations).map(object).filter((p): p is Row => !!p)
  const enabled = unique(load.map(p => p.guardian_enabled).filter((v): v is boolean => typeof v === "boolean"))
  const conditions = unique(load.map(p => number(p.guardian_conditions)).filter((v): v is number => v !== null && Number.isInteger(v)))
  const source = input?.fields.asr_source
  const failures = list(raw.failures)
  const snapshot = list(raw.phone_stages).map(object).filter((p): p is Row => !!p && p.event === "phone.input.stage" && p.client_message_id === id)
    .map(p => object(p.fields)).find(p => p?.phase === "completed" && p.stage === "activity_snapshot")
  const js = list(raw.phone_stages).map(object).filter((p): p is Row => !!p && p.clock === "phone_monotonic_ms" &&
    !!identifier(p.clock_id) && outputIds.includes(String(p.output_id)) && number(p.monotonic_ms) !== null)
  const pairs = outputIds.flatMap(outputId => {
    const first = js.filter(p => p.output_id === outputId && object(p.fields)?.stage === "output_first_text")
    const queued = js.filter(p => p.output_id === outputId && object(p.fields)?.stage === "output_first_segment_queued")
    if (first.length !== 1 || queued.length !== 1 || first[0].clock_id !== queued[0].clock_id) return []
    const start = number(first[0].monotonic_ms)!, end = number(queued[0].monotonic_ms)!
    return end >= start ? [{...metric(end - start, "same_phone_js_clock_first_text_to_first_sentence_queue"), start, end,
      clockKey: `phone-js:${String(first[0].clock_id)}`}] : []
  })
  const stages = {
    activitySnapshot: metric(number(snapshot?.elapsed_ms), "phone_activity_snapshot_request_interval"),
    sentenceBuffer: pairs.length === 1 ? pairs[0] : metric(null, "same_phone_js_clock_first_text_to_first_sentence_queue"),
    asr: input ? nativeMetric(input.fields.last_speech_read_completed_ms, input.fields.final_emitted_ms, input.clockId, "same_android_clock_speech_end_to_final", input.at) : metric(null, "same_android_clock_speech_end_to_final"),
    submission: metric(number(submission?.elapsed_ms), "reported_phone_submission_request_interval"),
    serverAdmission: metric(admission.every(v => v !== null) ? admission.reduce<number>((sum, v) => sum + (v ?? 0), 0) : null, "server_input_to_dispatch"),
    dispatchToFirstText: metric(number(d.dispatch_to_first_public_text_ms), "server_dispatch_to_first_public_text_not_pure_inference"),
    serverFirstText: metric(number(d.input_to_first_public_text_ms), "server_input_to_first_public_text"),
    voice: playback ? nativeMetric(playback.fields.speech_request_started_ms, playback.at, playback.clockId, "same_android_clock_voice_request_to_playback_event") : metric(null, "same_android_clock_voice_request_to_playback_event"),
  }
  const total = totalTiming(raw.phone_end_to_end, outputIds)
  return {id, at: date(raw.input_at), text: text(raw.text), replies: outputs,
    status: failures.length ? "failed" : outputs.some(o => o.text.trim()) ? "answered" : "waiting",
    total, stages,
    asrSource: source === "local" || source === "cloud" || source === "local_fallback" ? source : "unknown",
    missing: unique([...tokens(raw.missing), ...(total.milliseconds === null ? ["phoneEndToEnd"] : []), ...Object.entries(stages).filter(([, v]) => v.milliseconds === null).map(([key]) => key)]),
    guardianLoad: {enabled: enabled.length === 1 ? enabled[0] : null, conditions: conditions.length === 1 ? conditions[0] : null}}
}
function guardianFrameStages(points: Row[], frame?: Row): Pick<GuardianStages, "frameToSubmit" | "localClip" | "confirmation"> {
  const rows = frame ? points.filter(p => p.clock === "android_elapsed_realtime_ms" && p.clock_id === frame.clock_id &&
    number(p.monotonic_ms) !== null && Number(p.monotonic_ms) >= Number(frame.monotonic_ms)) : []
  const at = (stage: string): number | null => {
    const values = unique(rows.filter(p => (p.stage ?? object(p.fields)?.stage) === stage).map(p => number(p.monotonic_ms)))
    return values.length === 1 ? values[0] : null
  }
  const interval = (start: unknown, end: unknown, basis: string): ConversationMetric => frame
    ? nativeMetric(start, end, String(frame.clock_id), basis) : metric(null, basis)
  return {
    frameToSubmit: interval(frame?.monotonic_ms, at("guardian_frame_submitted"), "same_android_clock_frame_to_confirmation_submission"),
    localClip: interval(at("guardian_clip_started"), at("guardian_clip_completed"), "same_android_clock_mobileclip_interval"),
    confirmation: interval(at("guardian_frame_submitted"), at("guardian_confirmation_received"), "same_android_clock_cloud_confirmation_roundtrip_not_pure_inference"),
  }
}
function guardianStages(points: Row[], outputIds: string[], runIds: string[], frame?: Row): GuardianStages {
  const native = points.filter(p => p.clock === "android_elapsed_realtime_ms" && identifier(p.clock_id) &&
    number(p.monotonic_ms) !== null && outputIds.includes(String(p.output_id)) &&
    (!runIds.length || runIds.includes(String(p.run_id))) && p.is_ack === false)
  const heads = native.filter(p => ["first_content_head_advanced", "segment_content_head_advanced", "selected_audio_progress"].includes(String(p.stage)))
  const clockIds = unique(heads.map(p => p.clock_id))
  const head = clockIds.length === 1 ? heads.sort((a, b) => Number(a.monotonic_ms) - Number(b.monotonic_ms))[0] : undefined
  // Before playback, independently completed stages can already be shown for one unambiguous output.
  const identities = unique(native.map(p => JSON.stringify([p.clock_id, p.output_id, p.run_id])))
  const reference = head ?? (identities.length === 1 ? [...native].sort((a, b) => Number(b.monotonic_ms) - Number(a.monotonic_ms))[0] : undefined)
  // Every interval belongs to the same exact output, run and named device clock.
  const related = reference ? native.filter(p => p.clock_id === reference.clock_id && p.output_id === reference.output_id && p.run_id === reference.run_id) : []
  const point = (stage: string): Row | undefined => {
    const rows = related.filter(p => p.stage === stage)
    return unique(rows.map(p => p.monotonic_ms)).length === 1 ? rows[0] : undefined
  }
  const pair = (from: string, to: string, basis: string): ConversationMetric => {
    const a = point(from), b = point(to)
    return a && b && reference && Number(b.monotonic_ms) <= Number(reference.monotonic_ms)
      ? nativeMetric(a.monotonic_ms, b.monotonic_ms, String(reference.clock_id), basis) : metric(null, basis)
  }
  const received = point("guardian_output_received")
  const requestValue = head?.speech_request_started_ms ?? object(head?.fields)?.speech_request_started_ms
  const request = number(requestValue) !== null && Number(requestValue) > 0 ? Number(requestValue) : null
  const preparationEnd = point("speech_preparation_completed")
  return {
    frameToOutput: frame && received && frame.clock_id === received.clock_id
      ? nativeMetric(frame.monotonic_ms, received.monotonic_ms, String(frame.clock_id), "same_android_clock_frame_to_output_received")
      : metric(null, "same_android_clock_frame_to_output_received"),
    ...guardianFrameStages([], frame),
    serverAdmission: metric(null, "server_admission_to_dispatch_interval"),
    dispatchToFirstText: metric(null, "server_dispatch_to_first_public_text_not_pure_inference"),
    preparation: metric(null, "server_preparation_interval"),
    outputToPreparation: pair("guardian_output_received", "speech_preparation_started", "same_android_clock_output_to_speech_preparation"),
    phonePreparation: pair("speech_preparation_started", "speech_preparation_completed", "same_android_clock_speech_preparation"),
    commitWait: pair("prepared_commit_wait_started", "prepared_commit_wait_completed", "same_android_clock_prepared_commit_wait"),
    preparationToPlayer: preparationEnd && head && request !== null && request <= Number(head.monotonic_ms)
      ? nativeMetric(preparationEnd.monotonic_ms, request, String(head.clock_id), "same_android_clock_preparation_complete_to_player_request")
      : metric(null, "same_android_clock_preparation_complete_to_player_request"),
    playerStart: head ? nativeMetric(request, head.monotonic_ms, String(head.clock_id), "same_android_clock_player_request_to_progress")
      : metric(null, "same_android_clock_player_request_to_progress"),
  }
}
function guardian(raw: Row, knownReplies: ConversationReply[]): ConversationGuardian | null {
  const id = identifier(raw.trace_id)
  if (!id) return null
  const outputIds = ids(raw.output_ids), runIds = ids(raw.run_ids)
  const frames = list(raw.frames).map(object).filter((p): p is Row => !!p && p.clock === "android_elapsed_realtime_ms" &&
    !!identifier(p.clock_id) && number(p.monotonic_ms) !== null && (!runIds.length || runIds.includes(String(p.run_id))))
  const outputs = list(raw.phone_output_stages).map(object).filter((p): p is Row => !!p && outputIds.includes(String(p.output_id)) &&
    p.is_ack === false && (!runIds.length || runIds.includes(String(p.run_id))) && p.clock === "android_elapsed_realtime_ms" && !!identifier(p.clock_id) && number(p.monotonic_ms) !== null &&
    ["first_content_head_advanced", "segment_content_head_advanced", "selected_audio_progress"].includes(String(p.stage)))
  const validFrames = frames.filter(p => p.frame_timestamp_basis === "native_mark_on_js_callback_not_sensor_capture")
  const points = unique(validFrames.map(p => `${String(p.clock_id)}:${String(p.monotonic_ms)}`))
  const confirmationIds = ids(raw.confirmation_event_ids)
  const confirmations = list(raw.confirmations).map(object).filter((p): p is Row => !!p &&
    !!identifier(p.event_id) && confirmationIds.includes(String(p.event_id)))
  const hasConfirmation = confirmationIds.length > 0 && confirmationIds.every(id => confirmations.some(p => p.event_id === id))
  const frame = points.length === 1 ? validFrames[0] : undefined
  const start = frame ? number(frame.monotonic_ms) : null
  const end = frame && start !== null ? outputs.filter(p => p.clock_id === frame.clock_id)
    .map(p => number(p.monotonic_ms)!).filter(at => at >= start).sort((a, b) => a - b)[0] : undefined
  const computed = start !== null && end !== undefined ? end - start : null
  const api = object(raw.phone_end_to_end), duration = number(raw.duration_ms), apiDuration = number(api?.duration_ms)
  const measured = api?.status === "measured" && api.basis === "native_frame_callback_to_phone_playback_progress" &&
    duration !== null && apiDuration !== null && Math.abs(duration - apiDuration) <= 1 && computed !== null &&
    Math.abs(duration - computed) <= 1 && hasConfirmation && validFrames.length === frames.length
  const reason = !hasConfirmation ? "missing_confirmation_evidence" : validFrames.length !== frames.length || !validFrames.length
    ? "unknown_frame_timestamp_basis" : points.length !== 1 ? "ambiguous_frame_marker"
    : computed === null ? "missing_same_clock_playback" : !measured ? "server_total_not_measured_or_inconsistent" : ""
  const basis = "same_android_clock_frame_callback_to_playback_event_not_sensor_or_acoustic"
  const stages = {...guardianStages(list(raw.phone_output_stages).map(object).filter((p): p is Row => !!p), outputIds, runIds, frame),
    ...guardianFrameStages(list(raw.frame_stages).map(object).filter((p): p is Row => !!p && p.trace_id === id && runIds.includes(String(p.run_id))), frame)}
  const durations = object(raw.durations)
  if (hasConfirmation) {
    stages.serverAdmission = metric(number(durations?.admission_to_dispatch_ms), "server_admission_to_dispatch_interval")
    stages.dispatchToFirstText = metric(number(durations?.dispatch_to_first_public_text_ms), "server_dispatch_to_first_public_text_not_pure_inference")
  }
  return {id, runIds, outputIds, replies: knownReplies.filter(r => outputIds.includes(r.id)),
    total: measured ? {...metric(duration, basis), start: start!, end: end!, clockKey: `android:${String(frame!.clock_id)}`} : metric(null, basis, reason),
    stages,
    hasFrame: validFrames.length > 0, hasConfirmation, hasPlayback: outputs.length > 0,
    missing: unique([...tokens(raw.missing), ...(!measured ? [reason] : [])])}

}
/** Fail closed on top-level/session mismatch. Unknown fields and private/tool payloads are dropped. */
export function parseConversationData(value: unknown, expectedSessionId: string): ConversationData {
  const root = object(value)
  if (!identifier(expectedSessionId) || !root || root.schema_version !== "aios.conversation_trace/v1" || root.session_id !== expectedSessionId || !Array.isArray(root.turns)) {
    throw new Error("INVALID_CONVERSATION_TRACE_RESPONSE")
  }
  const warnings: string[] = [], turns: ConversationTurn[] = [], seen = new Set<string>()
  for (const item of root.turns.slice(-100)) {
    const raw = object(item)
    if (!raw || raw.session_id !== expectedSessionId || (raw.visibility !== undefined && raw.visibility !== "public")) {warnings.push("ignored_mismatched_turn");continue}
    const projected = turn(raw)
    if (!projected || seen.has(projected.id)) {warnings.push("ignored_invalid_or_duplicate_turn");continue}
    seen.add(projected.id);turns.push(projected)
  }
  const knownReplies = turns.flatMap(t => t.replies), guardians: ConversationGuardian[] = [], guardianIds = new Set<string>()
  for (const item of list(root.guardian_traces).slice(-100)) {
    const raw = object(item), projected = raw ? guardian(raw, knownReplies) : null
    if (projected && !guardianIds.has(projected.id)) {guardians.push(projected);guardianIds.add(projected.id)}
  }
  return {sessionId: expectedSessionId, turns, guardians, warnings: unique(warnings)}
}
/** A single existing GET. The caller owns credentials, cancellation and refresh cadence. */
export async function loadConversationData(get: (path: string) => Promise<unknown>, sessionId: string): Promise<ConversationData> {
  if (!identifier(sessionId)) throw new Error("INVALID_CONVERSATION_SESSION_ID")
  return parseConversationData(await get(`/api/v1/sessions/${encodeURIComponent(sessionId)}/trace?limit=100`), sessionId)
}

/** Supplement missing measurements from the existing native cache, with exact causal IDs only. */
export function overlayNativeConversation(data: ConversationData, raw: string): ConversationData {
  const maximumBytes = 1_048_576
  if (!identifier(data.sessionId) || !raw || raw.length > maximumBytes) return data
  // Bound UTF-8 bytes as well as JS characters before parsing untrusted diagnostics.
  let bytes = 0
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x80) bytes++
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length && raw.charCodeAt(i + 1) >= 0xdc00 && raw.charCodeAt(i + 1) <= 0xdfff) {bytes += 4;i++}
    else bytes += 3
    if (bytes > maximumBytes) return data
  }
  let parsed: unknown
  try {parsed = JSON.parse(raw)} catch {return data}
  const source = Array.isArray(parsed) ? parsed : object(parsed)?.events
  if (!Array.isArray(source)) return data
  const rows = source.slice(-512).map(object).filter((row): row is Row => !!row &&
    row.session_id === data.sessionId && row.clock === "android_elapsed_realtime_ms" &&
    !!identifier(row.clockId) && number(row.monotonicMs) !== null)
  const observedField: Record<string, string> = {
    first_content_head_advanced: "firstContentHeadAdvancedMonotonicMs",
    segment_content_head_advanced: "segmentContentHeadAdvancedMonotonicMs",
    selected_audio_progress: "selectedAudioProgressMonotonicMs",
  }
  let changed = false
  const turns = data.turns.map(turn => {
    const inputs = rows.filter(row => row.event === "utterance_final_timing" && row.client_message_id === turn.id &&
      !!identifier(row.utteranceId) && number(row.lastSpeechChunkReadCompletedMonotonicMs) !== null &&
      Number(row.lastSpeechChunkReadCompletedMonotonicMs) > 0 &&
      span(row.lastSpeechChunkReadCompletedMonotonicMs, row.monotonicMs) !== null)
    const identities = unique(inputs.map(row => JSON.stringify([row.clockId, row.utteranceId, row.lastSpeechChunkReadCompletedMonotonicMs])))
    if (identities.length !== 1) return turn
    const input = inputs[0], clockId = String(input.clockId), start = Number(input.lastSpeechChunkReadCompletedMonotonicMs)
    const outputIds = turn.replies.map(reply => reply.id)
    const playback = rows.filter(row => row.clockId === clockId && row.isAck === false && !!identifier(row.output_id) && outputIds.includes(String(row.output_id)))
      .flatMap(row => {
        const field = observedField[String(row.event)], at = field ? number(row[field]) : null
        // Each event owns a different observation. Sticky first-head fields on later segments are not evidence.
        return at !== null && at > 0 && at >= start && at <= Number(row.monotonicMs) ? [{row, at}] : []
      }).sort((a, b) => a.at - b.at)[0]
    let total = turn.total, asr = turn.stages.asr, voice = turn.stages.voice
    if (total.milliseconds === null && playback) total = nativeMetric(start, playback.at, clockId,
      "phone_speech_end_to_playback_excludes_bluetooth_transport_and_acoustics")
    const finals = unique(inputs.map(row => number(row.finalDispatchedMonotonicMs)))
    if (asr.milliseconds === null && finals.length === 1 && finals[0] !== null) {
      const measured = nativeMetric(start, finals[0], clockId, "same_android_clock_speech_end_to_final", Math.min(...inputs.map(row => Number(row.monotonicMs))))
      if (measured.milliseconds !== null) asr = measured
    }
    if (voice.milliseconds === null && playback && number(playback.row.speechRequestStartedMonotonicMs) !== null &&
        Number(playback.row.speechRequestStartedMonotonicMs) > 0) {
      const measured = nativeMetric(playback.row.speechRequestStartedMonotonicMs, playback.at, clockId,
        "same_android_clock_voice_request_to_playback_event")
      if (measured.milliseconds !== null) voice = measured
    }
    if (total === turn.total && asr === turn.stages.asr && voice === turn.stages.voice) return turn
    changed = true
    const sources = unique(inputs.map(row => row.asrSource)), source = sources.length === 1 ? sources[0] : null
    return {...turn, total, stages: {...turn.stages, asr, voice},
      asrSource: turn.asrSource === "unknown" && asr.milliseconds !== null && (source === "local" || source === "cloud" || source === "local_fallback") ? source : turn.asrSource,
      missing: turn.missing.filter(key => !((key === "phoneEndToEnd" || key === "phone_speech_end_to_playback") && total.milliseconds !== null) &&
        !(key === "asr" && asr.milliseconds !== null) && !(key === "voice" && voice.milliseconds !== null))}
  })
  const guardians = data.guardians.map(g => {
    if (!g.hasConfirmation || !g.runIds.length || !g.outputIds.length) return g
    const projected = nativeGuardian(rows, g.id, g.runIds, g.outputIds, g)
    return JSON.stringify(projected) === JSON.stringify(g) ? g : projected
  })
  if (guardians.some((g, i) => g !== data.guardians[i])) changed = true
  return changed ? {...data, turns, guardians} : data
}

/** Bounded native snapshot projection. Synthetic code identities never become Runtime sessions. */
function nativeGuardianRows(raw: string, sessionId: string): Row[] {
  if (!raw || raw.length > 1_048_576) return []
  let parsed: unknown
  try {parsed = JSON.parse(raw)} catch {return []}
  const values = Array.isArray(parsed) ? parsed : object(parsed)?.events
  if (!Array.isArray(values)) return []
  return values.slice(-512).map(object).filter((row): row is Row => !!row && row.session_id === sessionId &&
    row.clock === "android_elapsed_realtime_ms" && !!identifier(row.clockId) && number(row.monotonicMs) !== null)
}
function nativeGuardian(raw: Row[], id: string, runIds: string[], outputIds: string[], previous?: ConversationGuardian): ConversationGuardian {
  const rows = raw.filter(row => runIds.includes(String(row.run_id)))
  // Older persisted bindFrame records put the original native frame mark in monotonicMs.
  // Wall time belongs to later binding, so it is never a substitute for this explicit basis.
  const frames = rows.filter(row => row.event === "target_frame_timing" && row.trace_id === id &&
    row.frameTimestampBasis === "native_mark_on_js_callback_not_sensor_capture")
    .map((row): Row => ({...row, frameCallbackMonotonicMs: row.frameCallbackMonotonicMs === undefined ? row.monotonicMs : row.frameCallbackMonotonicMs}))
    .filter(row => number(row.frameCallbackMonotonicMs) !== null && Number(row.frameCallbackMonotonicMs) > 0 &&
      Number(row.frameCallbackMonotonicMs) <= Number(row.monotonicMs))
  const points = unique(frames.map(row => JSON.stringify([row.clockId, row.frameCallbackMonotonicMs])))
  const frame = points.length === 1 ? {clock_id: frames[0].clockId, monotonic_ms: frames[0].frameCallbackMonotonicMs} : undefined
  const ownField: Record<string, string> = {first_content_head_advanced: "firstContentHeadAdvancedMonotonicMs",
    segment_content_head_advanced: "segmentContentHeadAdvancedMonotonicMs", selected_audio_progress: "selectedAudioProgressMonotonicMs"}
  const stages = rows.filter(row => outputIds.includes(String(row.output_id)) && row.isAck === false).flatMap(row => {
    const key = ownField[String(row.event)], at = key ? number(row[key]) : number(row.monotonicMs)
    if (at === null || at <= 0 || at > Number(row.monotonicMs)) return []
    return [{clock: row.clock, clock_id: row.clockId, monotonic_ms: at, run_id: row.run_id,
      output_id: row.output_id, stage: row.event, is_ack: false, speech_request_started_ms: row.speechRequestStartedMonotonicMs}]
  })
  const head = frame ? stages.filter(row => ownField[String(row.stage)] && row.clock_id === frame.clock_id &&
    row.monotonic_ms >= Number(frame.monotonic_ms)).sort((a, b) => a.monotonic_ms - b.monotonic_ms)[0] : undefined
  const frameStages = rows.filter(row => row.trace_id === id).map(row => ({clock: row.clock, clock_id: row.clockId,
    monotonic_ms: row.monotonicMs, stage: row.event}))
  const measuredStages = {...guardianStages(stages, outputIds, runIds, frame), ...guardianFrameStages(frameStages, frame)}
  const mergedStages = {...measuredStages}
  for (const [key, value] of Object.entries(previous?.stages ?? {})) {
    if (value.milliseconds !== null) mergedStages[key as GuardianStage] = value
  }
  const total = previous?.total.milliseconds !== undefined && previous.total.milliseconds !== null ? previous.total : frame && head
    ? nativeMetric(frame.monotonic_ms, head.monotonic_ms, String(frame.clock_id), "same_android_clock_frame_callback_to_playback_event_not_sensor_or_acoustic")
    : metric(null, "same_android_clock_frame_callback_to_playback_event_not_sensor_or_acoustic", points.length > 1 ? "ambiguous_frame_marker" : "missing_same_clock_playback")
  return {id, runIds, outputIds, replies: previous?.replies ?? [], total, stages: mergedStages,
    hasFrame: !!frame || !!previous?.hasFrame, hasConfirmation: !!previous?.hasConfirmation || mergedStages.confirmation.milliseconds !== null,
    hasPlayback: stages.some(row => !!ownField[String(row.stage)]) || !!previous?.hasPlayback,
    missing: unique([...(previous?.missing ?? []).filter(key => !(key in mergedStages && mergedStages[key as GuardianStage].milliseconds !== null) && !(total.milliseconds !== null &&
      ["phone_frame_marker", "phone_output_stages", "missing_same_clock_playback", "server_total_not_measured_or_inconsistent"].includes(key))),
      ...(total.milliseconds === null ? ["missing_same_clock_playback"] : []),
      ...Object.entries(mergedStages).filter(([, value]) => value.milliseconds === null).map(([key]) => key)])}
}
export function parseNativeCodeGuardians(raw: string, sessionId: string, knownRunIds: readonly string[]): ConversationData {
  const data: ConversationData = {sessionId, turns: [], guardians: [], warnings: []}
  if (!identifier(sessionId)?.startsWith("code:")) return data
  const rows = nativeGuardianRows(raw, sessionId)
  for (const runId of unique([...knownRunIds]).slice(-100)) {
    if (!identifier(runId)?.startsWith("code:")) continue
    const matching = rows.filter(row => row.run_id === runId)
    const traceIds = unique(matching.filter(row => row.event === "target_frame_timing").map(row => identifier(row.trace_id)).filter((id): id is string => !!id))
    const outputIds = unique(matching.map(row => identifier(row.output_id)).filter((id): id is string => !!id))
    // A synthetic code run is owned by exactly one explicit output id.
    if (outputIds.length !== 1 || runId !== `code:${outputIds[0]}`) continue
    for (const traceId of traceIds.length ? traceIds : [runId]) data.guardians.push(nativeGuardian(rows, traceId, [runId], outputIds))
  }
  return data
}
