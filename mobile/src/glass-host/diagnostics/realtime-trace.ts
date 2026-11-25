import type {RuntimeEvent, RunView} from "../../../../aios/packages/runtime-client/src/index"

export type TracePoint = {
  clock: "server" | "android_monotonic" | "phone_monotonic"
  at: number
  pid?: number
  generation?: number
}
export type TraceStatus = "unrecorded" | "created" | "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled"
export type TracePhaseKind = "run" | "model" | "model_queue" | "tool" | "preparation" | "connection" | "audio"
export type TracePhase = {
  id: string
  kind: TracePhaseKind
  lane: string
  status: TraceStatus
  start: TracePoint | null
  end: TracePoint | null
  durationMs: number | null
  budgetMs: number | null
  budget: "unknown" | "within" | "over"
  reused: boolean | null
  overlap: boolean | null
}
export type TraceEvent = {
  id: string
  type: string
  sequence: number | null
  at: TracePoint | null
  invocationId: string | null
  jobId: string | null
  summary: Record<string, string | number | boolean>
}
export type TraceRun = {
  endToEnd?: import("./end-to-end").EndToEndTiming

  key: string
  runId: string | null
  sessionId: string
  status: TraceStatus
  models: string[]
  firstBodyServerMs: number | null
  firstBodyBudgetMs: number | null
  firstBodyBudget: "unknown" | "within" | "over"
  firstBodyAt: TracePoint | null
  firstAckAt: TracePoint | null
  phases: TracePhase[]
  events: TraceEvent[]
  evidence: {complete: boolean; missing: string[]; warnings: string[]}
  audio: {status: "unrecorded" | "associated" | "unassociated"; firstAck: TracePoint | null; firstBody: TracePoint | null}
}
/** A runId is accepted only when a producer has an exact association, never a time-window guess. */
export type LocalTraceTiming = {
  id: string
  sessionId: string
  runId?: string | null
  stage: string
  kind: "connection" | "audio"
  phase: "started" | "completed" | "failed" | "received"
  point: TracePoint
  /** Exact originating operation; required for pairing start/end across retries. */
  operationId: string
  audioRole?: "ack" | "body"
  /** Set only for a physical playback callback; routing/interrupt verdicts cannot set it. */
  physicalPlayback?: boolean
}
export type TraceOptions = {
  localTimings?: readonly LocalTraceTiming[]
  budgetsMs?: Partial<Record<TracePhaseKind | "first_body", number>>
}

const token = (value: unknown): string | null => typeof value === "string" &&
  /^[a-zA-Z0-9_.:/@-]{1,160}$/.test(value) && !/(?:sk-|bearer|api[_-]?key|secret|token=)/i.test(value) ? value : null
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
const serverPoint = (value: string): TracePoint | null => {
  const at = Date.parse(value)
  return Number.isFinite(at) ? {clock: "server", at} : null
}
const validPoint = (point: TracePoint): TracePoint | null => {
  if (number(point.at) === null || point.clock === "server") return null
  if (!["android_monotonic", "phone_monotonic"].includes(point.clock) ||
    !Number.isSafeInteger(point.pid) || Number(point.pid) <= 0 || !Number.isSafeInteger(point.generation) || Number(point.generation) < 0) return null
  return {clock: point.clock, at: point.at, pid: point.pid, generation: point.generation}
}
export function traceDuration(start: TracePoint | null, end: TracePoint | null): number | null {
  if (!start || !end || start.clock !== end.clock) return null
  if (start.clock !== "server" && (start.pid === undefined || start.generation === undefined ||
    start.pid !== end.pid || start.generation !== end.generation)) return null
  const elapsed = end.at - start.at
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null
}
const statuses: Record<string, TraceStatus> = {
  created: "created", requested: "queued", queued: "queued", started: "running", running: "running", waiting: "waiting",
  completed: "completed", resolved: "completed", failed: "failed", timeout: "failed", cancelled: "cancelled", preempted: "cancelled",
}
const safeSummary = (payload: Record<string, unknown>): TraceEvent["summary"] => {
  const result: TraceEvent["summary"] = {}
  // Deliberately no text, thought, arguments, error messages, URLs, or provider response objects.
  for (const key of ["model", "actual_model", "provider", "tool_name", "failure_code", "status", "state", "kind", "lane"]) {
    const value = token(payload[key])
    if (value) result[key] = value
  }
  for (const key of ["latency_ms", "queue_ms", "overlap_ms", "duration_ms", "retry_attempt", "retries_used", "max_retries", "backoff_ms", "preparation_lead_ms", "preparation_overlap_ms"]) {
    const value = number(payload[key])
    if (value !== null) result[key] = value
  }
  for (const key of ["reused", "overlap", "candidate_reused", "public_delta_ready_at_confirmation", "outcome_ready_at_confirmation"]) if (typeof payload[key] === "boolean") result[key] = payload[key]
  return result
}
const publicDelta = (event: RuntimeEvent): "body" | "ack" | null => {
  if (event.visibility !== "public" || event.event_type !== "assistant.user_output.delta") return null
  const p = event.public_payload
  if ([p.kind, p.output_kind, p.channel].some(value => ["thinking", "reasoning", "analysis", "status", "internal", "private"].includes(String(value)))) return null
  const text = typeof p.text_delta === "string" ? p.text_delta.trim() : ""
  if (!text || /^<(?:think|analysis|reasoning)>/i.test(text)) return null
  return /^(?:我看一下|我看看|让我看一下|稍等|请稍等|正在处理|让我想想|let me (?:check|look)|one moment)[。.!！…\s]*$/i.test(text) ? "ack" : "body"
}

/** Read-only, deterministic projection. Server timestamps are never subtracted from device clocks. */
export function projectRealtimeTraces(events: readonly RuntimeEvent[], runs: readonly RunView[], options: TraceOptions = {}): TraceRun[] {
  const groups = new Map<string, TraceRun>()
  const outputs = new Map<string, {run: TraceRun; deltas: RuntimeEvent[]}>()
  const snapshots = new Map<string, RunView>()
  const ensure = (sessionId: string, runId: string | null): TraceRun => {
    const key = JSON.stringify([sessionId, runId])
    let group = groups.get(key)
    if (!group) {
      group = {key, runId, sessionId, status: "unrecorded", models: [], firstBodyServerMs: null,
        firstBodyBudgetMs: number(options.budgetsMs?.first_body), firstBodyBudget: "unknown",
        firstBodyAt: null, firstAckAt: null, phases: [], events: [],
        evidence: {complete: false, missing: [], warnings: []}, audio: {status: "unrecorded", firstAck: null, firstBody: null}}
      groups.set(key, group)
    }
    return group
  }
  const phase = (run: TraceRun, kind: TracePhaseKind, id: string, lane = id): TracePhase => {
    let found = run.phases.find(item => item.id === id && item.kind === kind)
    if (!found) {
      found = {id, kind, lane, status: "unrecorded", start: null, end: null, durationMs: null,
        budgetMs: number(options.budgetsMs?.[kind]), budget: "unknown", reused: null, overlap: null}
      run.phases.push(found)
    }
    return found
  }
  for (const run of runs) {
    const group = ensure(run.session_id, run.run_id)
    snapshots.set(group.key, run)
    group.status = run.status
  }
  const seen = new Set<string>()
  const ordered = [...events].sort((a, b) => a.session_id.localeCompare(b.session_id) || a.sequence - b.sequence || a.event_id.localeCompare(b.event_id))
  for (const event of ordered) {
    if (event.visibility === "internal") continue
    const eventKey = JSON.stringify([event.session_id, event.event_id])
    if (seen.has(eventKey)) continue
    seen.add(eventKey)
    const run = ensure(event.session_id, event.run_id ?? null)
    const p = event.public_payload ?? {}
    const at = serverPoint(event.occurred_at)
    const invocation = token(event.invocation_id) ?? token(p.invocation_id)
    const job = token(p.job_id)
    const type = /^[a-z_]+(?:\.[a-z_]+)+$/.test(event.event_type) ? event.event_type : "event.unrecognized"
    run.events.push({id: token(event.event_id) ?? `event_${run.events.length}`, type, sequence: event.sequence,
      at, invocationId: invocation, jobId: job, summary: safeSummary(p)})
    const role = publicDelta(event)
    if (role) {
      const outputKey = JSON.stringify([run.key, invocation, token(p.output_id) ?? event.event_id])
      const output = outputs.get(outputKey) ?? {run, deltas: []}
      output.deltas.push(event)
      outputs.set(outputKey, output)
    }
    let item: TracePhase | undefined
    const suffix = type.split(".").pop() ?? ""
    if (type.startsWith("run.")) {
      item = phase(run, "run", "run")
      if (statuses[suffix]) run.status = statuses[suffix]
    } else if (type.startsWith("model.retry.") && invocation && number(p.retry_attempt) !== null) {
      item = phase(run, "model_queue", `retry:${invocation}:${p.retry_attempt}`, `invocation:${invocation}`)
      if (suffix === "scheduled") {item.start = at; item.status = "queued"}
      if (suffix === "started") {item.end = at; item.status = "completed"}
    } else if (type.startsWith("model.job.") && job) {
      // Jobs and invocations have independent lanes even when they share an invocation id.
      item = phase(run, suffix === "queued" ? "model_queue" : "model", `job:${job}`, `job:${job}`)
      if (suffix === "started") {
        const queue = phase(run, "model_queue", `job:${job}`, `job:${job}`)
        queue.end = at
        queue.status = "completed"
      }
    } else if (/^model\.(started|completed|failed|cancelled)$/.test(type) && invocation) {
      item = phase(run, "model", `invocation:${invocation}`)
      const model = token(p.actual_model) ?? token(p.model)
      if (model && !run.models.includes(model)) run.models.push(model)
    } else if (type.startsWith("tool.") && token(p.call_id)) {
      item = phase(run, "tool", `tool:${invocation ?? "unknown"}:${token(p.call_id)}`)
    } else if (type.startsWith("input.preparation.")) {
      item = phase(run, "preparation", `preparation:${invocation ?? token(p.preparation_id) ?? event.event_id}`)
      if (typeof p.candidate_reused === "boolean") item.reused = p.candidate_reused
      else if (typeof p.reused === "boolean") item.reused = p.reused
      else if (p.status === "reused") item.reused = true
      else if (["fallback", "failed", "cancelled"].includes(String(p.status))) item.reused = false
      if (typeof p.overlap === "boolean") item.overlap = p.overlap
      else if (number(p.preparation_overlap_ms) !== null) item.overlap = Number(p.preparation_overlap_ms) > 0
      else if (number(p.overlap_ms) !== null) item.overlap = Number(p.overlap_ms) > 0
    }
    if (!item) continue
    if (statuses[suffix] && !type.startsWith("model.retry.")) item.status = statuses[suffix]
    if (suffix === "resolved") item.status = statuses[String(p.status)] ?? (p.status === "reused" || p.status === "fallback" ? "completed" : "unrecorded")
    if (["created", "requested", "queued", "started"].includes(suffix) && !type.startsWith("model.retry.")) item.start ??= at
    if (["completed", "failed", "timeout", "cancelled", "preempted", "resolved"].includes(suffix)) item.end = at
  }
  for (const {run, deltas} of outputs.values()) {
    const text = deltas.map(event => String(event.public_payload.text_delta)).join("")
    if (/^\s*<(?:think|analysis|reasoning)>/i.test(text)) continue
    const ack = /^\s*(?:我看一下|我看看|让我看一下|稍等|请稍等|正在处理|让我想想|let me (?:check|look)|one moment)[。.!！…\s]*/i.exec(text)
    const first = serverPoint(deltas[0].occurred_at)
    if (ack && first && (!run.firstAckAt || first.at < run.firstAckAt.at)) run.firstAckAt = first
    const bodyOffset = ack ? ack[0].length : text.length - text.trimStart().length
    if (!text.slice(bodyOffset).trim()) continue
    let consumed = 0
    const bodyEvent = deltas.find(event => {
      consumed += String(event.public_payload.text_delta).length
      return consumed > bodyOffset
    })
    const point = bodyEvent ? serverPoint(bodyEvent.occurred_at) : null
    if (point && (!run.firstBodyAt || point.at < run.firstBodyAt.at)) run.firstBodyAt = point
  }
  const localSeen = new Set<string>()
  for (const event of options.localTimings ?? []) {
    const point = validPoint(event.point)
    if (!point) continue
    const identity = JSON.stringify([event.sessionId, event.id, point.clock, point.pid, point.generation])
    if (localSeen.has(identity)) continue
    localSeen.add(identity)
    const run = ensure(event.sessionId, event.runId ?? null)
    const id = `local:${point.clock}:${point.pid}:${point.generation}:${token(event.operationId) ?? "unknown"}:${token(event.stage) ?? "unknown"}`
    const item = phase(run, event.kind, id)
    if (event.phase === "started") item.start ??= point
    if (["completed", "failed"].includes(event.phase)) item.end = point
    if (event.phase === "failed" || event.phase === "completed" || item.status === "unrecorded")
      item.status = event.phase === "failed" ? "failed" : event.phase === "completed" ? "completed" : "running"
    run.events.push({id: token(event.id) ?? id, type: `local.${event.kind}.${event.phase}`, sequence: null, at: point,
      invocationId: null, jobId: null, summary: {stage: token(event.stage) ?? "unknown", associated: !!event.runId}})
    if (event.kind === "audio") {
      run.audio.status = event.runId ? "associated" : "unassociated"
      if (event.physicalPlayback && event.phase === "started") {
        if (event.audioRole === "ack") run.audio.firstAck ??= point
        if (event.audioRole === "body") run.audio.firstBody ??= point
      }
    }
  }
  for (const run of groups.values()) {
    const snapshot = snapshots.get(run.key)
    if (snapshot) run.status = snapshot.status
    const runPhase = run.phases.find(item => item.kind === "run")
    run.firstBodyServerMs = traceDuration(runPhase?.start ?? null, run.firstBodyAt)
    run.firstBodyBudget = run.firstBodyServerMs === null || run.firstBodyBudgetMs === null ? "unknown" :
      run.firstBodyServerMs > run.firstBodyBudgetMs ? "over" : "within"
    for (const item of run.phases) {
      item.durationMs = traceDuration(item.start, item.end)
      item.budget = item.durationMs === null || item.budgetMs === null ? "unknown" : item.durationMs > item.budgetMs ? "over" : "within"
      if (!item.start || !item.end) run.evidence.missing.push(`${item.kind}:${item.id}:boundary`)
      else if (item.durationMs === null) run.evidence.warnings.push(`${item.kind}:${item.id}:invalid_clock_or_order`)
    }
    if (!runPhase?.start) run.evidence.missing.push("run_start")
    if (!run.firstBodyAt) run.evidence.missing.push("first_body")
    if (!run.audio.firstBody) run.evidence.missing.push("physical_body_audio")
    if (!run.models.length) run.evidence.missing.push("model")
    if (!run.runId) run.evidence.warnings.push("unassociated_events")
    if (run.audio.firstBody) run.evidence.warnings.push("server_to_audio_latency_unavailable_across_clocks")
    run.evidence.complete = run.evidence.missing.length === 0 && run.evidence.warnings.length === 0
  }
  return [...groups.values()]
}
