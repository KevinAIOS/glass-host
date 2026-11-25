import type {SemanticActionEvent, SemanticActionName} from "../../../miniapp/src/modules/interaction"

export const INPUT_STREAMS = ["button_press", "touch_event", "head_position", "accel_event"] as const
const gestures: Record<string, SemanticActionName> = {
  single_tap: "activate",
  double_tap: "back",
  triple_tap: "open_menu",
  long_press: "open_menu",
  swipe_up: "scroll_backward",
  swipe_down: "scroll_forward",
  swipe_left: "previous",
  swipe_right: "next",
  swipe_forward: "next",
  swipe_backward: "previous",
  forward_swipe: "next",
  backward_swipe: "previous",
  foreground_enter: "activate",
  foreground_exit: "cancel",
  system_exit: "back",
  up_swipe: "scroll_backward",
  down_swipe: "scroll_forward",
  cancel: "cancel",
}
interface Control {
  time: number
  sequence?: number
  stamp?: number
  signature: string
  start?: number
  action: SemanticActionName
  simulated: boolean
  cancelled?: boolean
}

/** Bounded, deterministic input normalization. Device clocks are never compared with Host wall time. */
export class SemanticInput {
  private controls = new Map<string, Control>()
  private sequence = 0
  private epoch = 0
  private session = "input-0"
  private window = 0
  private count = 0
  private rejected = {invalid: 0, stale: 0, duplicate: 0, limited: 0}
  constructor(private now: () => number = Date.now) {}
  reset(): SemanticActionEvent[] {
    const cancelled = this.cancel()
    this.controls.clear()
    this.session = `input-${++this.epoch}-${this.now()}`
    this.window = this.now()
    this.count = 0
    return cancelled
  }
  cancel(): SemanticActionEvent[] {
    const result: SemanticActionEvent[] = []
    for (const [key, state] of this.controls)
      if (state.start !== undefined) {
        const [source, ...control] = key.split(":")
        result.push(
          this.event(
            source as SemanticActionEvent["source_capability"],
            control.join(":"),
            state.action,
            "cancel",
            state.start,
            0,
            0,
            state.simulated,
          ),
        )
        state.start = undefined
        state.cancelled = true
      }
    return result
  }
  snapshot() {
    return {session: this.session, controls: this.controls.size, sequence: this.sequence, rejected: {...this.rejected}}
  }
  private event(
    source: SemanticActionEvent["source_capability"],
    id: string,
    action: SemanticActionName,
    phase: SemanticActionEvent["phase"],
    start: number,
    delta: number,
    velocity: number,
    simulated: boolean,
  ): SemanticActionEvent {
    return {
      schema_version: 1,
      action,
      phase,
      control_id: id,
      source_capability: source,
      delta,
      velocity,
      duration_ms: Math.max(0, this.now() - start),
      timestamp: this.now(),
      sequence: ++this.sequence,
      device_session: this.session,
      simulated,
    }
  }
  accept(stream: string, input: unknown): SemanticActionEvent[] {
    if (!INPUT_STREAMS.includes(stream as (typeof INPUT_STREAMS)[number])) return []
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      this.rejected.invalid++
      return []
    }
    const data = input as Record<string, unknown>,
      now = this.now()
    if (data.device_session !== undefined && data.device_session !== this.session) {
      this.rejected.stale++
      return []
    }
    // receivedAt is optional Host ingress metadata; device timestamp stays an ordering hint only.
    if (typeof data.receivedAt === "number" && (now - data.receivedAt > 1000 || data.receivedAt > now + 100)) {
      this.rejected.stale++
      return []
    }
    const source =
      stream === "button_press"
        ? "button"
        : stream === "touch_event"
        ? "touch"
        : stream === "head_position"
        ? "head"
        : "imu"
    const rawId = data.buttonId ?? data.control_id ?? data.eventSource ?? source
    const rawGesture = data.gestureName ?? data.kind ?? ""
    if (typeof rawId !== "string" || !rawId.length || rawId.length > 80 || typeof rawGesture !== "string") {
      this.rejected.invalid++
      return []
    }
    const id = rawId,
      gesture = rawGesture
    let action: SemanticActionName | undefined =
      source === "button"
        ? data.pressType === "long"
          ? "open_menu"
          : data.pressType === "short"
          ? "activate"
          : undefined
        : source === "touch"
        ? Object.prototype.hasOwnProperty.call(gestures, gesture)
          ? gestures[gesture]
          : undefined
        : source === "head"
        ? data.position === "up"
          ? "activate"
          : data.position === "down"
          ? "cancel"
          : undefined
        : "adjust"
    if (
      !action ||
      (source === "imu" && ![data.x, data.y, data.z].every((v) => typeof v === "number" && Number.isFinite(v)))
    ) {
      this.rejected.invalid++
      return []
    }
    const phase = data.phase === undefined ? "end" : data.phase
    if (typeof phase !== "string" || !["start", "update", "end", "cancel"].includes(phase)) {
      this.rejected.invalid++
      return []
    }
    const key = `${source}:${id}`,
      prior = this.controls.get(key)
    const sequence = typeof data.sequence === "number" ? data.sequence : undefined
    const stamp = typeof data.timestamp === "number" ? data.timestamp : undefined
    if (
      (sequence !== undefined &&
        (!Number.isSafeInteger(sequence) ||
          sequence < 0 ||
          (prior?.sequence !== undefined && sequence <= prior.sequence))) ||
      (stamp !== undefined && (!Number.isFinite(stamp) || (prior?.stamp !== undefined && stamp < prior.stamp)))
    ) {
      this.rejected.stale++
      return []
    }
    if (prior?.cancelled && data.phase !== undefined && phase !== "start") {
      this.rejected.stale++
      return []
    }
    const signature = `${action}:${phase}:${gesture}:${source === "head" ? data.position : ""}`
    if (
      prior &&
      signature === prior.signature &&
      (source === "head" || now - prior.time < (source === "imu" || phase === "update" ? 33 : 50))
    ) {
      this.rejected.duplicate++
      return []
    }
    const terminal = phase === "end" || phase === "cancel"
    if (now - this.window >= 1000) {
      this.window = now
      this.count = 0
    }
    if (++this.count > 60 && !(terminal && prior?.start !== undefined)) {
      this.rejected.limited++
      return []
    }
    if (!prior && this.controls.size >= 64) {
      this.rejected.limited++
      return []
    }
    if (phase === "update" && prior?.start === undefined) {
      this.rejected.stale++
      return []
    }
    if (phase === "cancel") action = prior?.action ?? action
    const start = prior?.start ?? now
    const delta =
      typeof data.delta === "number" && Number.isFinite(data.delta)
        ? Math.max(-1000, Math.min(1000, data.delta))
        : source === "imu"
        ? (data.x as number)
        : action.includes("backward") || action === "previous"
        ? -1
        : 1
    const velocity =
      typeof data.velocity === "number" && Number.isFinite(data.velocity)
        ? Math.max(-1000, Math.min(1000, data.velocity))
        : 0
    const result: SemanticActionEvent[] = []
    if (phase === "start" && prior?.start !== undefined)
      result.push(this.event(source, id, prior.action, "cancel", prior.start, 0, 0, data.simulated === true))
    result.push(
      this.event(
        source,
        id,
        action,
        phase as SemanticActionEvent["phase"],
        phase === "start" ? now : start,
        delta,
        velocity,
        data.simulated === true,
      ),
    )
    this.controls.set(key, {
      time: now,
      sequence,
      stamp,
      signature,
      action,
      simulated: data.simulated === true,
      start: terminal ? undefined : phase === "start" ? now : start,
    })
    return result
  }
}
