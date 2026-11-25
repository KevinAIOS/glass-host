/** Bounded, metadata-only process-local timing. Never changes delivery or awaits diagnostics. */
export type RealityTimingRow = {
  id: string; experience: string; subscriptionId: string; version: number; frameId: string
  inputKind?: "video" | "audio"; audioStartMs?: number; audioEndMs?: number; anchorKind?: "observation_window_end"
  status: "received" | "dispatched" | "failed"; inputToReceiptMs: number | null; inputToDispatchMs: number | null
  eventKind: "wake" | "segment_event" | "unknown"; segmentId: string | null; segmentEventType: string | null
  anchorBasis?: "audio_record_sample_position" | "phone_receive_estimate"; anchorLowerMs?: number; anchorUpperMs?: number; receiptUncertaintyMs?: number | null
  dispatchUncertaintyMs: number | null; nodeProcessingMs: number | null; missing: string[]
}
type Input = {anchorLowerMs?: number; anchorUpperMs?: number; anchorBasis?: "audio_record_sample_position"; lease: string; session: string; source: string; id: string; at: number; inputKind?: "video" | "audio"; audioStartMs?: number; audioEndMs?: number}
type Sample = Input & {sent: number; ack?: number; hub?: number; clock?: string}
type Call = {classificationConflict?: boolean; row: RealityTimingRow; key: string; at: number; receipt?: number; hub?: number; dispatch?: number; nodeDuration?: number; clock?: string}
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const classification = (d: Record<string, unknown>): Pick<RealityTimingRow, "eventKind" | "segmentId" | "segmentEventType"> => {
  const segmentId = id(d.segment_id) ? d.segment_id : null
  const segmentEventType = typeof d.segment_event_type === "string" && ["segment.opened", "segment.reopened", "segment.event", "segment.closed"].includes(d.segment_event_type) ? d.segment_event_type : null
  return {eventKind:d.wake === true ? "wake" : d.wake === false && segmentId !== null ? "segment_event" : "unknown", segmentId, segmentEventType}
}
const key = (s: Input) => JSON.stringify([s.lease, s.session, s.source, s.inputKind ?? "video", s.id])
const inputId = (t: Record<string, unknown>) => t.input_kind === "audio" ? t.audio_chunk_id : t.frame_id
const audioTiming = (t: Record<string, unknown>) => t.input_kind === "audio" && t.anchor_kind === "observation_window_end" &&
  num(t.audio_start_ms) && num(t.audio_end_ms) && t.audio_end_ms >= t.audio_start_ms
export class RealityTiming {
  private account = ""
  private frames = new Map<string, Sample>()
  private calls = new Map<string, Call>()
  constructor(private now = () => performance.now()) {}
  clear() {this.account = ""; this.frames.clear(); this.calls.clear()}
  private select(account: string) {
    if (this.account !== account) {this.clear(); this.account = account}
    return !!account
  }
  private prune() {
    const now = this.now()
    for (const [k, s] of this.frames) if (now - s.at > 120_000) this.frames.delete(k)
    while (this.frames.size > 2048) this.frames.delete(this.frames.keys().next().value!)
    while (this.calls.size > 100) this.calls.delete(this.calls.keys().next().value!)
  }
  input(account: string, sample: Input, sent: number) {
    if (!this.select(account) || ![sample.lease, sample.session, sample.source, sample.id].every(id) || !num(sample.at) || !num(sent) || sent < sample.at) return
    if (sample.inputKind === "audio" && (!num(sample.audioStartMs) || !num(sample.audioEndMs) || sample.audioEndMs !== sample.at || sample.audioEndMs < sample.audioStartMs)) return
    this.frames.set(key(sample), {...sample, sent}); this.prune()
  }
  acknowledged(account: string, sample: Input, raw: unknown, at: number) {
    if (account !== this.account) return
    this.prune()
    const s = this.frames.get(key(sample)), t = obj(obj(raw).timing)
    if (!s || !num(at) || at < s.sent || t.schema !== "aios.reality-timing/v1" ||
      inputId(t) !== s.id || (s.inputKind === "audio" ? !audioTiming(t) || t.audio_start_ms !== s.audioStartMs || t.audio_end_ms !== s.audioEndMs : t.input_kind === "audio") || t.source !== s.source || !id(t.hub_clock_id) || !num(t.hub_received_ms)) return
    s.ack = at; s.hub = t.hub_received_ms; s.clock = t.hub_clock_id
    for (const call of this.calls.values()) if (call.key === key(sample)) this.calculate(call)
  }
  failed(account: string, sample: Input) {
    if (account !== this.account || !this.frames.has(key(sample))) return
    const k = `failed:${key(sample)}`
    this.calls.set(k, {key:key(sample), at:this.now(), row:{id:sample.id, experience:"输入交付", subscriptionId:"", version:0,
      frameId:sample.id, inputKind:sample.inputKind ?? "video", eventKind:"unknown", segmentId:null, segmentEventType:null, status:"failed", inputToReceiptMs:null, inputToDispatchMs:null, dispatchUncertaintyMs:null,
      nodeProcessingMs:null, missing:["input_delivery_failed"]}}); this.prune()
  }
  /** Authenticated transport receipt, before dispatch. Does not claim handler execution. */
  received(account: string, raw: unknown, lease: string, at = this.now(), notificationOnly = false) {
    if (!this.select(account) || !num(at)) return
    this.prune()
    const d = obj(raw), t = obj(d.timing), scope = obj(t.source_scope), sub = obj(d.subscription)
    if (d.schema !== "aios.reality-delivery/v0" || d.phase === "supplement" || !id(d.event_id) || !id(d.experience) ||
      !id(sub.id) || !num(sub.version) || !Number.isInteger(sub.version)) return
    const callKey = JSON.stringify([lease, d.event_id])
    const previous = this.calls.get(callKey)
    if (previous) {
      const incoming = classification(d)
      if (!previous.classificationConflict && previous.row.eventKind === "unknown") Object.assign(previous.row, incoming)
      else if (incoming.eventKind !== "unknown" && (incoming.eventKind !== previous.row.eventKind ||
        (incoming.segmentId !== null && previous.row.segmentId !== null && incoming.segmentId !== previous.row.segmentId))) {
        previous.classificationConflict = true; previous.row.eventKind = "unknown"; previous.row.segmentId = null; previous.row.segmentEventType = null
      }
    }
    if (previous && (notificationOnly || previous.row.status === "received")) return // retries never restart clocks
    if (previous) {
      previous.row.status = "received"; previous.receipt = at; this.calculate(previous); return
    }
    const kind = t.input_kind === "audio" ? "audio" : "video"
    const valid = (kind !== "audio" || audioTiming(t)) && t.schema === "aios.reality-timing/v1" && scope.lease_id === lease && id(scope.client_session) && id(t.source) && id(inputId(t))
    const k = valid ? key({lease, session:scope.client_session as string, source:t.source as string, id:inputId(t) as string, inputKind:kind, at:0}) : ""
    const call: Call = {key:k, at, receipt:notificationOnly ? undefined : at, hub:num(t.hub_received_ms) ? t.hub_received_ms : undefined,
      dispatch:num(t.hub_dispatch_ms) ? t.hub_dispatch_ms : undefined, clock:id(t.hub_clock_id) ? t.hub_clock_id : undefined,
      nodeDuration:num(t.node_received_ms) && num(t.node_dispatch_ms) && t.node_dispatch_ms >= t.node_received_ms ? t.node_dispatch_ms-t.node_received_ms : undefined,
      row:{...classification(d), id:d.event_id, experience:d.experience, subscriptionId:sub.id, version:sub.version, frameId:valid ? inputId(t) as string : "", inputKind:kind,
        ...(kind === "audio" && audioTiming(t) ? {audioStartMs:t.audio_start_ms as number, audioEndMs:t.audio_end_ms as number, anchorKind:"observation_window_end" as const} : {}),
        status:notificationOnly ? "dispatched" : "received", inputToReceiptMs:null, inputToDispatchMs:null, dispatchUncertaintyMs:null, nodeProcessingMs:null, missing:[]}}
    this.prune(); this.calculate(call); this.calls.set(callKey, call); this.prune()
  }
  private calculate(c: Call) {
    const r = c.row, s = this.frames.get(c.key)
    r.missing = []; r.inputToReceiptMs = null; r.inputToDispatchMs = null; r.dispatchUncertaintyMs = null
    r.nodeProcessingMs = c.nodeDuration ?? null
    if (!s || c.at < s.at || (r.inputKind === "audio" && (r.audioEndMs !== s.audioEndMs || r.audioStartMs !== s.audioStartMs))) {r.missing.push("input_not_correlated_in_this_process"); return}
    let anchorLow = s.at, anchorHigh = s.at
    r.receiptUncertaintyMs = null
    if (r.inputKind === "audio") {
      r.anchorBasis = s.anchorBasis ?? "phone_receive_estimate"
      const hasBounds = s.anchorBasis !== undefined || s.anchorLowerMs !== undefined || s.anchorUpperMs !== undefined
      if (hasBounds) {
        if (s.anchorBasis !== "audio_record_sample_position" || !num(s.anchorLowerMs) || !num(s.anchorUpperMs) ||
            s.anchorLowerMs > s.at || s.anchorUpperMs < s.at || s.anchorUpperMs-s.anchorLowerMs > 1000) {
          r.missing.push("audio_anchor_bounds_invalid"); return
        }
        anchorLow = s.anchorLowerMs; anchorHigh = s.anchorUpperMs
        r.anchorLowerMs = anchorLow; r.anchorUpperMs = anchorHigh
      }
    }
    if (num(c.receipt) && c.receipt >= anchorLow) {
      const low = Math.max(0, c.receipt-anchorHigh), high = c.receipt-anchorLow
      r.inputToReceiptMs = (low+high)/2; r.receiptUncertaintyMs = (high-low)/2
    }
    if (!num(s.ack) || s.clock !== c.clock || s.hub !== c.hub || !num(c.dispatch) || !num(c.hub) || c.dispatch < c.hub) {
      r.missing.push("hub_clock_roundtrip_unavailable"); return
    }
    // The Hub receive instant lies inside this exact phone request roundtrip.
    // Translate its later dispatch using an interval, not phone/server wall clocks.
    // Allow 200 ppm relative drift + 1 ms read precision; no symmetric network assumption.
    const delta = c.dispatch-c.hub, error = 1 + delta * 0.0002
    const low = Math.max(0, s.sent-anchorHigh+delta-error)
    const high = Math.min(c.at-anchorLow, s.ack-anchorLow+delta+error)
    if (high < low) {r.missing.push("inconsistent_clock_evidence"); return}
    r.inputToDispatchMs = (low+high)/2; r.dispatchUncertaintyMs = (high-low)/2
  }
  snapshot(account: string): RealityTimingRow[] {
    if (!this.select(account)) return []
    this.prune()
    return [...this.calls.values()].reverse().map(c => ({...c.row, missing:[...c.row.missing]}))
  }
}
export const realityTiming = new RealityTiming()
