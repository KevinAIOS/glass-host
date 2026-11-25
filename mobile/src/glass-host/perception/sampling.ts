/**
 * Sampling rules shared by every perception subscriber.
 *
 * A miniapp `stream()` request, a Runtime Activity's observation policy and the
 * system perception agent's "look closer" request are all translated into one
 * `SamplingRule`, so the bus needs a single notion of "is this subscriber due".
 * Everything here is pure: no clocks, no devices.
 */

export type SamplingRule = {
  /** Deliver at most one frame per interval. */
  interval_ms?: number
  /** Deliver when the frame changed enough, but not more often than min_interval_ms. */
  on_change?: {min_interval_ms: number; threshold: number}
  /** While the user speaks (and shortly after) deliver at active_interval_ms instead. */
  on_speech?: {active_interval_ms: number; post_speech_hold_ms: number}
  /** The shortest period this subscriber may ever be scheduled at. */
  min_period_ms?: number
}

export type SpeechState = {speaking: boolean; lastSpeech: number}

/** Per-subscriber scheduling state owned by the bus. */
export type SubscriberClock = {lastVisual: number; nextVisual: number}

export const DEFAULT_MIN_PERIOD_MS = 250

export const boosted = (rule: SamplingRule, speech: SpeechState, at: number) =>
  !!rule.on_speech && (speech.speaking || at - speech.lastSpeech <= rule.on_speech.post_speech_hold_ms)

/** Before capturing: could this subscriber use a frame now? */
export function wantsFrame(rule: SamplingRule, clock: SubscriberClock, speech: SpeechState, now: number): boolean {
  if (now < clock.nextVisual) return false
  const elapsed = now - clock.lastVisual
  return (
    (rule.interval_ms !== undefined && elapsed >= rule.interval_ms) ||
    rule.on_change !== undefined ||
    (boosted(rule, speech, now) && elapsed >= rule.on_speech!.active_interval_ms)
  )
}

/** How long until this subscriber should be considered again. */
export function period(rule: SamplingRule, speech: SpeechState, now: number, floorMs = DEFAULT_MIN_PERIOD_MS): number {
  const candidates = [
    rule.interval_ms ?? Infinity,
    rule.on_change?.min_interval_ms ?? Infinity,
    boosted(rule, speech, now) ? rule.on_speech!.active_interval_ms : Infinity,
  ]
  return Math.max(rule.min_period_ms ?? floorMs, Math.min(...candidates))
}

/** After capturing: does the captured frame actually satisfy the rule? */
export function dueAtFrame(
  rule: SamplingRule,
  clock: SubscriberClock,
  speech: SpeechState,
  frame: {monotonicMs: number; frameDiff?: number},
): boolean {
  const elapsed = frame.monotonicMs - clock.lastVisual
  const intervalDue = rule.interval_ms !== undefined && elapsed >= rule.interval_ms
  const changeDue =
    rule.on_change !== undefined &&
    elapsed >= rule.on_change.min_interval_ms &&
    typeof frame.frameDiff === "number" &&
    frame.frameDiff >= rule.on_change.threshold
  const boostDue = boosted(rule, speech, frame.monotonicMs) && elapsed >= rule.on_speech!.active_interval_ms
  return intervalDue || changeDue || boostDue
}

/** A temporary "look closer" override: the shortest interval wins while it lasts. */
export function withBoost(rule: SamplingRule, boost: {intervalMs: number; until: number} | undefined, now: number): SamplingRule {
  if (!boost || now >= boost.until) return rule
  return {...rule, interval_ms: Math.min(rule.interval_ms ?? Infinity, boost.intervalMs), min_period_ms: Math.min(rule.min_period_ms ?? Infinity, boost.intervalMs)}
}

export const VIDEO_FPS = [1, 2, 7, 15, 24, 30] as const
export type VideoFps = (typeof VIDEO_FPS)[number]
export const VIDEO_RESOLUTIONS = ["360p", "540p", "720p"] as const
export type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number]

/** A contract `VideoOptions` becomes an interval rule with the fps as its floor. */
export function ruleFromFps(fps: VideoFps): SamplingRule {
  const interval = Math.round(1000 / fps)
  return {interval_ms: interval, min_period_ms: interval}
}

/** A Runtime observation policy keeps exactly the semantics `RuntimePerception` had. */
export function ruleFromObservationPolicy(policy: {
  visual?: {source_enabled?: boolean; interval_rule?: {enabled?: boolean; interval_ms?: number}; change_rule?: {enabled?: boolean; frame_diff_threshold?: number; min_interval_ms?: number}}
  conditional?: {enabled?: boolean; speech_visual_boost?: {enabled?: boolean; active_interval_ms?: number; post_speech_hold_ms?: number}}
}): SamplingRule {
  const rule: SamplingRule = {min_period_ms: DEFAULT_MIN_PERIOD_MS}
  const visual = policy.visual
  if (visual?.interval_rule?.enabled) rule.interval_ms = visual.interval_rule.interval_ms ?? 1000
  // A code stream asks the Hub for 7-15 fps; the 250 ms floor would cap it at 4.
  if (rule.interval_ms !== undefined && rule.interval_ms < DEFAULT_MIN_PERIOD_MS) rule.min_period_ms = Math.max(100, rule.interval_ms)
  if (visual?.change_rule?.enabled)
    rule.on_change = {min_interval_ms: visual.change_rule.min_interval_ms ?? 1000, threshold: visual.change_rule.frame_diff_threshold ?? 0.1}
  const boost = policy.conditional?.speech_visual_boost
  if (policy.conditional?.enabled === true && boost?.enabled === true)
    rule.on_speech = {active_interval_ms: boost.active_interval_ms ?? 1000, post_speech_hold_ms: boost.post_speech_hold_ms ?? 0}
  return rule
}
