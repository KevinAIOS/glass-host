import type {WorkbenchTiming} from "./runtime-workbench"

export type PhoneTrace = {event_id: string; event: "phone.input.binding" | "phone.input.stage" | "phone.native.timing" | "phone.frame.binding";
  client_message_id?: string; run_id?: string; output_id?: string; utterance_id?: string;
  clock: "android_elapsed_realtime_ms" | "phone_monotonic_ms"; clock_id: string; monotonic_ms: number;
  fields: Record<string, string | number | boolean>}
type Entry = {sessionId: string; value: PhoneTrace}
type Storage = {load(): string | undefined; save(value: string): void}
const validId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(v)
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const nativeStages = new Set(["input_message_bound", "utterance_start", "utterance_wake", "utterance_final_timing", "target_frame_timing",
  "guardian_output_received", "speech_preparation_started", "speech_preparation_completed", "prepared_commit_wait_started", "prepared_commit_wait_completed",
  "guardian_clip_started", "guardian_clip_completed", "guardian_frame_submitted", "guardian_confirmation_received",
  "stream_request_started", "stream_response_headers", "stream_segment_queued", "stream_failed", "stream_cancelled",
  "stream_playback_complete", "tts_ready", "tts_synthesis", "interrupted", "first_content_head_advanced",
  "segment_content_head_advanced", "selected_audio_progress", "first_audio_bytes", "first_pcm_bytes", "first_content_written",
  "first_audio_write", "player_prepare_started", "player_track_started", "output_route_verified", "player_ready", "player_drain_timeout"])
const numericFields: Record<string, string> = {pcmReadCompletedMonotonicMs: "pcm_read_completed_ms",
  lastSpeechChunkReadCompletedMonotonicMs: "last_speech_read_completed_ms", endpointDecisionMonotonicMs: "endpoint_detected_ms",
  finalDispatchedMonotonicMs: "final_emitted_ms", speechRequestStartedMonotonicMs: "speech_request_started_ms",
  playerPositionMs: "playback_position_ms", cloudWaitMs: "cloud_wait_ms", ttsMs: "synthesis_ms", elapsedMs: "elapsed_ms"}
let context: (() => Record<string, boolean | number | string>) | undefined
/** A read-only observer is registered only when the existing perception host is already created. */
export function observePhoneTraceContext(read: () => Record<string, boolean | number | string>) {context = read}

/** Durable bounded outbox. Never awaits on any voice/input/output path; failures retain exact IDs for retry. */
export class RuntimePhoneTraces {
  private queue: Entry[] = []
  private seen = new Set<string>()
  private inputs = new Map<string, {sessionId: string; messageId: string}>()
  private timingBindings = new Map<string, {sessionId: string; messageId: string}>()
  private contexts = new WeakMap<WorkbenchTiming, Record<string, boolean | number | string>>()
  private pendingTimings = new Map<string, WorkbenchTiming[]>()
  private accepted = new Set<string>()
  private savePending = false
  private sequence = 0
  private epoch = 0
  private flushing = false
  private retryGroups = new Map<string, {failures: number; after: number}>()
  private outputStages = new Map<string, Set<"first_text" | "first_segment_queued">>()
  private priorityStreak = 0
  constructor(private storage: Storage, private send: (sessionId: string, events: PhoneTrace[]) => Promise<{accepted: string[]; duplicates: string[]}>,
    private clockId: string, private now: () => number = () => performance.now()) {
    try {const stored = JSON.parse(storage.load() ?? "null")
      if (stored && Array.isArray(stored.queue) && Array.isArray(stored.seen)) {
        this.queue = stored.queue.slice(-1024)
        this.seen = new Set(stored.seen.filter(validId).slice(-2048))
        this.accepted = new Set((stored.accepted ?? []).filter(validId).slice(-128))
      }
    } catch { /* Corrupt diagnostics must never affect audio. */ }
  }
  private save() {
    if (this.savePending) return
    this.savePending = true
    queueMicrotask(() => {
      this.savePending = false
      try {this.storage.save(JSON.stringify({queue: this.queue, seen: [...this.seen], accepted: [...this.accepted]}))} catch { /* Best effort. */ }
    })
  }
  clear() {this.epoch++; this.queue = []; this.seen.clear(); this.inputs.clear(); this.accepted.clear(); this.timingBindings.clear(); this.pendingTimings.clear(); this.retryGroups.clear(); this.outputStages.clear(); this.priorityStreak = 0; this.save()}
  private add(entry: Entry) {
    if (!validId(entry.sessionId) || !validId(entry.value.event_id) || !finite(entry.value.monotonic_ms) || this.seen.has(entry.value.event_id)) return
    this.seen.add(entry.value.event_id)
    while (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!)
    this.queue.push(entry)
    if (this.queue.length > 1024) this.queue.shift()
    this.save()
  }
  bindInput(utteranceId: string, sessionId: string, messageId: string) {
    if (![utteranceId, sessionId, messageId].every(validId)) return
    const existing = this.inputs.get(utteranceId)
    if (existing && (existing.sessionId !== sessionId || existing.messageId !== messageId)) return
    this.inputs.set(utteranceId, {sessionId, messageId})
    while (this.inputs.size > 128) this.inputs.delete(this.inputs.keys().next().value!)
    // Only native emits the binding event: its startup clock prevents reused utterance IDs
    // in a later process from being joined to an earlier capture.
    this.save()
  }
  timing(event: WorkbenchTiming) {
    let observed = {}; try {observed = context?.() ?? {}} catch { /* State unavailable. */ }
    this.contexts.set(event, observed)
    if (event.clientMessageId && event.sessionId) this.timingBindings.set(event.traceId, {sessionId: event.sessionId, messageId: event.clientMessageId})
    if (event.clientMessageId && ["run_submit", "activity_submit"].includes(event.stage) && event.phase === "completed") {
      this.accepted.add(event.clientMessageId)
      while (this.accepted.size > 128) this.accepted.delete(this.accepted.values().next().value!)
    }
    const binding = this.timingBindings.get(event.traceId)
    if (!binding) {
      const list = this.pendingTimings.get(event.traceId) ?? []; list.push(event)
      this.pendingTimings.set(event.traceId, list.slice(-24))
      while (this.pendingTimings.size > 128) this.pendingTimings.delete(this.pendingTimings.keys().next().value!)
      return
    }
    const pending = this.pendingTimings.get(event.traceId) ?? []; this.pendingTimings.delete(event.traceId)
    for (const row of [...pending, event]) {
      if (!finite(row.monotonicMs)) continue
      const observed = this.contexts.get(row) ?? {}
      this.add({sessionId: binding.sessionId, value: {event_id: `${this.clockId}:${++this.sequence}`, event: "phone.input.stage",
        client_message_id: binding.messageId, clock: "phone_monotonic_ms", clock_id: this.clockId, monotonic_ms: row.monotonicMs,
        fields: {stage: row.stage, phase: row.phase,
          ...(row.preparationReason ? {preparation_reason: row.preparationReason} : {}),
          ...(row.preparationPhase ? {preparation_phase: row.preparationPhase} : {}),
          ...(row.candidateId ? {candidate_id: row.candidateId} : {}), ...(finite(row.elapsedMs) ? {elapsed_ms: row.elapsedMs} : {}), ...observed}}})
    }
    while (this.timingBindings.size > 128) this.timingBindings.delete(this.timingBindings.keys().next().value!)
  }
  /** Observe an existing public output milestone; never substitute wall time or initiate work. */
  outputTiming(event: {phase?: "first_text" | "first_segment_queued"; outputId: string; sessionId?: string; runId?: string; monotonicMs?: number}) {
    const {phase, outputId, sessionId, runId, monotonicMs} = event
    if ((phase !== "first_text" && phase !== "first_segment_queued") || !validId(outputId) || !validId(sessionId) ||
        (runId !== undefined && !validId(runId)) || !finite(monotonicMs)) return
    const key = JSON.stringify([sessionId, outputId])
    const stages = this.outputStages.get(key) ?? new Set<"first_text" | "first_segment_queued">()
    if (stages.has(phase)) return
    stages.add(phase)
    this.outputStages.set(key, stages)
    while (this.outputStages.size > 128) this.outputStages.delete(this.outputStages.keys().next().value!)
    this.add({sessionId, value: {event_id: `${this.clockId}:${++this.sequence}`, event: "phone.native.timing",
      output_id: outputId, ...(runId !== undefined ? {run_id: runId} : {}), clock: "phone_monotonic_ms", clock_id: this.clockId,
      monotonic_ms: monotonicMs, fields: {stage: phase === "first_text" ? "output_first_text" : "output_first_segment_queued"}}})
  }
  native(raw: string) {
    let rows: Record<string, unknown>[]; try {rows = JSON.parse(raw); if (!Array.isArray(rows)) return} catch {return}
    for (const row of rows.slice(-384)) {
      if (!row || !nativeStages.has(String(row.event)) || !validId(row.eventId) || !validId(row.clockId) || !finite(row.monotonicMs)) continue
      const sessionId = validId(row.session_id) ? row.session_id : undefined
      // Code output IDs are local diagnostic groups, not Hub sessions. Their
      // bounded native evidence is read directly by the existing guardian view.
      if (!sessionId || sessionId.startsWith("code:")) continue
      const fields: PhoneTrace["fields"] = {stage: String(row.event)}
      for (const [from, to] of Object.entries(numericFields)) if (finite(row[from])) fields[to] = row[from] as number
      const observation = row.headObservationBasis === "audiotrack_marker_callback" ? "audio_track_marker" : row.headObservationBasis
      if (["poll_on_existing_player_work", "audio_track_marker", "existing_player_progress_loop"].includes(String(observation))) fields.playback_basis = String(observation)
      if (typeof row.isAck === "boolean") fields.is_ack = row.isAck
      if (typeof row.hasText === "boolean") fields.has_text = row.hasText
      if (["local", "cloud", "local_fallback"].includes(String(row.asrSource))) fields.asr_source = String(row.asrSource)
      if (validId(row.trace_id)) fields.trace_id = row.trace_id
      if (row.event === "target_frame_timing") fields.frame_timestamp_basis = "native_mark_on_js_callback_not_sensor_capture"
      // Segment metrics may also contain a previous segment's first-content value.
      // Select only this event's own observation, before diagnostic lock/serialization.
      const observedKey = ({first_content_head_advanced: "firstContentHeadAdvancedMonotonicMs",
        segment_content_head_advanced: "segmentContentHeadAdvancedMonotonicMs",
        selected_audio_progress: "selectedAudioProgressMonotonicMs"} as Record<string, string>)[String(row.event)]
      const observed = observedKey ? row[observedKey] : undefined
      const eventAt = finite(observed) && observed <= row.monotonicMs ? observed : row.monotonicMs
      const value: PhoneTrace = {event_id: row.eventId, event: row.event === "input_message_bound" ? "phone.input.binding" : row.event === "target_frame_timing" ? "phone.frame.binding" : "phone.native.timing", clock: "android_elapsed_realtime_ms",
        clock_id: row.clockId, monotonic_ms: eventAt, fields}
      if (validId(row.utteranceId)) value.utterance_id = row.utteranceId
      if (validId(row.client_message_id) && this.accepted.has(row.client_message_id)) value.client_message_id = row.client_message_id
      if (row.event === "input_message_bound") {
        const messageId = validId(row.client_message_id) ? row.client_message_id : undefined
        if (!messageId) continue
        value.client_message_id = messageId
      }
      if (validId(row.run_id)) value.run_id = row.run_id
      if (validId(row.output_id)) value.output_id = row.output_id
      // A frame can cause multiple runs: immutable identity includes the exact binding.
      if (row.event === "target_frame_timing" && value.run_id) value.event_id += `:${value.run_id}`
      this.add({sessionId, value})
    }
  }
  async flush() {
    if (this.flushing || !this.queue.length) return
    this.flushing = true
    const epoch = this.epoch
    let attempted = new Set<string>()
    let retryKey: string | undefined
    const groupOf = (row: Entry) => row.value.client_message_id ?? row.value.run_id ?? row.value.utterance_id
    const keyOf = (row: Entry) => JSON.stringify([row.sessionId, groupOf(row) ?? null])
    try {
      const now = this.now()
      const ready = this.queue.filter(row => (row.value.event === "phone.input.binding" || !row.value.client_message_id || this.accepted.has(row.value.client_message_id)) &&
        (this.retryGroups.get(keyOf(row))?.after ?? 0) <= now)
      if (!ready.length) return
      const groups = new Map<string, {row: Entry; priority: boolean}>()
      for (const row of ready) {
        const key = keyOf(row), priority = !!row.value.output_id ||
          (!!row.value.client_message_id && this.accepted.has(row.value.client_message_id))
        const group = groups.get(key)
        if (group) group.priority ||= priority
        else groups.set(key, {row, priority})
      }
      const priority = [...groups.values()].find(group => group.priority)
      const background = [...groups.values()].find(group => !group.priority)
      // Real submitted inputs and output evidence go first; reserve every fourth
      // eligible attempt for background evidence, even when that attempt fails.
      const selected = background && (!priority || this.priorityStreak >= 3) ? background : priority!
      this.priorityStreak = selected.priority ? Math.min(3, this.priorityStreak + 1) : 0
      const sessionId = selected.row.sessionId
      // Keep association failures in one input/run from blocking unrelated input groups.
      retryKey = keyOf(selected.row)
      const batch = ready.filter(row => keyOf(row) === retryKey).slice(0, 64)
      attempted = new Set(batch.map(row => row.value.event_id))
      const reply = await this.send(sessionId, batch.map(row => row.value))
      if (epoch !== this.epoch) return
      this.retryGroups.delete(retryKey)
      const sent = new Set(batch.map(row => row.value.event_id))
      const acked = new Set([...reply.accepted, ...reply.duplicates].filter(id => sent.has(id)))
      this.queue = this.queue.filter(row => !acked.has(row.value.event_id)); this.save()
    } catch {
      // A late/unknown association must not starve the next independent group.
      if (epoch === this.epoch && retryKey !== undefined) {
        const failures = Math.min(4, (this.retryGroups.get(retryKey)?.failures ?? 0) + 1)
        const delay = Math.min(60_000, 10_000 * 2 ** (failures - 1))
        // Only this session/input group waits. Preserve its evidence and exact IDs;
        // unrelated fresh inputs and playback receipts remain eligible on the next flush.
        this.retryGroups.delete(retryKey)
        this.retryGroups.set(retryKey, {failures, after: this.now() + delay})
        while (this.retryGroups.size > 128) this.retryGroups.delete(this.retryGroups.keys().next().value!)
        const failed = this.queue.filter(row => attempted.has(row.value.event_id))
        this.queue = [...this.queue.filter(row => !attempted.has(row.value.event_id)), ...failed]
        this.save()
      }
    }
    finally {this.flushing = false}
  }
}
