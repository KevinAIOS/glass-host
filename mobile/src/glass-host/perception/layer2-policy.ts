/**
 * Reality layer 2 — the per-condition submission state machine (contract §5).
 *
 * The on-phone ranker scores every frame per condition (z, population
 * normalised). These pure functions decide which conditions go to the Hub's
 * concrete head, keep the submission volume up by only ever LOWERING the
 * threshold, flag "blind" conditions, and add a small random exploration
 * quota. No clocks, no devices, no randomness of their own.
 */

export type Tier = "safety" | "reminder" | "chat"
export const TIERS: readonly Tier[] = ["safety", "reminder", "chat"]

export type Layer2Condition = {
  key: string
  /** Opaque Hub registration generation; changes when this condition is re-armed. */
  revision?: string
  phrases_en: string[]
  tier: Tier
  shape: string
  suppress_ms: number
  interval_ms: number
  reset_ms: number
  target_per_10min: number
}
export type Layer2Config = {version: string; enabled: boolean; fps: number; explore_rate: number; conditions: Layer2Condition[]; stream_confirmations?: boolean}

export const THRESHOLD_FLOOR = 1.5
export const THRESHOLD_STEP = 0.25
export const REVIEW_MS = 10 * 60_000
/** Blind = at the floor for this many consecutive review windows (30 min) and still under half the target. */
export const BLIND_WINDOWS = 3
export const EXPLORE_SCALE = 0.02
export const EXPLORE_PER_HOUR = 6
export const HOUR_MS = 3_600_000
/** A review window only counts when at least this share of the expected frames was actually scored. */
export const MIN_COVERAGE = 0.5

export type ReviewWindow = {submits: number; frames: number; covered: boolean; atFloor: boolean}

export type ConditionState = {
  tier: Tier
  revision?: string
  threshold: number
  inFlight: boolean
  /** Outstanding requests in this configuration generation. */
  pendingRequests?: number
  lastSubmittedFrame?: number
  lastSubmitAt: number
  /** Set by a "yes" verdict; cleared once the score stays under the line for reset_ms, or after suppress_ms. */
  awake: {since: number; lastAbove: number} | null
  windowStart: number
  windowSubmits: number
  windowFrames: number
  /** Most recent closed review windows, newest last, at most BLIND_WINDOWS. */
  history: ReviewWindow[]
  blind: boolean
  /** Exploration submissions within the last hour. */
  explores: number[]
}

export type Layer2States = Record<string, ConditionState>
export type Score = {raw: number; z: number}
export type Candidate = {key: string; z: number; raw: number; explore: boolean; p_submit: number}
export type Verdict = "yes" | "no" | "skipped"

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Validate the Hub's layer-2 config. Bad conditions are dropped; a bad envelope is null. */
export function parseConfig(value: unknown): Layer2Config | null {
  const doc = object(value)
  if (!doc || typeof doc.version !== "string" || typeof doc.enabled !== "boolean" || !Array.isArray(doc.conditions)) return null
  const fps = finite(doc.fps) && doc.fps > 0 ? doc.fps : 4
  const explore = finite(doc.explore_rate) && doc.explore_rate >= 0 && doc.explore_rate <= 1 ? doc.explore_rate : 0
  const seen = new Set<string>()
  const conditions: Layer2Condition[] = []
  for (const item of doc.conditions) {
    const c = object(item)
    if (!c || typeof c.key !== "string" || !c.key || seen.has(c.key)) continue
    const phrases = Array.isArray(c.phrases_en) ? c.phrases_en.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : []
    if (!phrases.length || !TIERS.includes(c.tier as Tier)) continue
    const ms = (v: unknown, fallback: number) => finite(v) && v >= 0 ? v : fallback
    seen.add(c.key)
    conditions.push({
      key: c.key, ...(typeof c.revision === "string" && c.revision ? {revision: c.revision} : {}), phrases_en: phrases, tier: c.tier as Tier, shape: typeof c.shape === "string" ? c.shape : "instant",
      suppress_ms: ms(c.suppress_ms, 10_000), interval_ms: ms(c.interval_ms, 1000), reset_ms: ms(c.reset_ms, 500),
      target_per_10min: finite(c.target_per_10min) && c.target_per_10min >= 0 ? c.target_per_10min : 0,
    })
  }
  return {version: doc.version, enabled: doc.enabled, fps, explore_rate: explore, conditions,
    ...(doc.stream_confirmations === true ? {stream_confirmations: true} : {})}
}

export function initialState(tier: Tier, tiers: Record<Tier, number>, now: number): ConditionState {
  return {tier, threshold: tiers[tier], inFlight: false, lastSubmitAt: -Infinity, awake: null,
    windowStart: now, windowSubmits: 0, windowFrames: 0, history: [], blind: false, explores: []}
}

/**
 * Carry state across a config change: a condition that stays (same key, same
 * tier) keeps its lowered threshold and history; a new or re-tiered one starts
 * fresh; a removed one is dropped.
 */
export function reconcile(previous: Layer2States, config: Layer2Config, tiers: Record<Tier, number>, now: number): Layer2States {
  const next: Layer2States = {}
  for (const c of config.conditions) {
    const old = previous[c.key]
    const state = old && old.tier === c.tier ? old : initialState(c.tier, tiers, now)
    // Calibration belongs to the condition; cooldown and outstanding work belong
    // to one registration only. Same-key disable/enable must not inherit them.
    next[c.key] = state.revision === c.revision ? state : {...state, revision: c.revision,
      awake: null, inFlight: false, pendingRequests: 0, lastSubmitAt: -Infinity, lastSubmittedFrame: undefined}
  }
  return next
}

/** Close the review window if it is due: lower the threshold (never raise it) and re-judge blindness. */
export function review(state: ConditionState, cond: Layer2Condition, now: number, expectedFrames: number): ConditionState {
  if (now - state.windowStart < REVIEW_MS) return state
  const covered = state.windowFrames >= expectedFrames * MIN_COVERAGE
  const atFloor = state.threshold <= THRESHOLD_FLOOR
  const window: ReviewWindow = {submits: state.windowSubmits, frames: state.windowFrames, covered, atFloor}
  const history = [...state.history, window].slice(-BLIND_WINDOWS)
  let threshold = state.threshold
  if (covered && state.windowSubmits < cond.target_per_10min) threshold = Math.max(THRESHOLD_FLOOR, threshold - THRESHOLD_STEP)
  let blind = state.blind
  if (history.length === BLIND_WINDOWS && history.every(w => w.covered)) {
    const submits = history.reduce((sum, w) => sum + w.submits, 0)
    const half = 0.5 * cond.target_per_10min * BLIND_WINDOWS
    blind = history.every(w => w.atFloor) && submits < half
  }
  return {...state, threshold, blind, history, windowStart: now, windowSubmits: 0, windowFrames: 0}
}

/** Awake bookkeeping for one scored frame. */
function wake(state: ConditionState, cond: Layer2Condition, z: number, now: number): ConditionState["awake"] {
  if (!state.awake) return null
  if (now - state.awake.since >= cond.suppress_ms) return null
  if (z >= state.threshold) return {...state.awake, lastAbove: now}
  return now - state.awake.lastAbove > cond.reset_ms ? null : state.awake
}

export type StepInput = {
  config: Layer2Config
  scores: Record<string, Score>
  now: number
  /** Frames the controller expects to score in one review window at its current rate. */
  expectedFrames: number
  /** Original source timestamp; never the HTTP request time. */
  capturedAt?: number
  /** Uniform [0, 1). Called at most twice per frame. */
  random(): number
}
export type StepResult = {states: Layer2States; candidates: Candidate[]; blind: string[]; blindChanged: boolean}

/**
 * One scored frame through every condition's state machine. The returned
 * candidates (crossing conditions plus at most one exploration pick) go out in
 * ONE submission; the caller marks them in flight with `markSubmitted`.
 */
function pending(state: ConditionState): number {return state.pendingRequests ?? (state.inFlight ? 1 : 0)}
function canSubmit(state: ConditionState, cond: Layer2Condition, input: StepInput): boolean {
  const limit = input.config.stream_confirmations === true && cond.shape === "state" ? 2 : 1
  return pending(state) < limit && (input.capturedAt === undefined || state.lastSubmittedFrame === undefined || input.capturedAt > state.lastSubmittedFrame)
}

export function step(states: Layer2States, input: StepInput): StepResult {
  const {config, scores, now, expectedFrames} = input
  const next: Layer2States = {}
  const candidates: Candidate[] = []
  let blindChanged = false
  for (const cond of config.conditions) {
    const before = states[cond.key]
    if (!before) continue
    let s = review(before, cond, now, expectedFrames)
    const score = scores[cond.key]
    if (score && finite(score.z)) {
      s = {...s, windowFrames: s.windowFrames + 1, awake: wake(s, cond, score.z, now)}
      if (score.z >= s.threshold && !s.awake && canSubmit(s, cond, input) && now - s.lastSubmitAt >= cond.interval_ms)
        candidates.push({key: cond.key, z: score.z, raw: score.raw, explore: false, p_submit: 1})
    }
    if (s.blind !== before.blind) blindChanged = true
    next[cond.key] = {...s, explores: s.explores.filter(at => now - at < HOUR_MS)}
  }
  // Exploration: with probability explore_rate × 0.02 per frame, one random
  // scored condition is submitted regardless of its score.
  const pExplore = config.explore_rate * EXPLORE_SCALE
  if (pExplore > 0 && input.random() < pExplore) {
    const chosen = new Set(candidates.map(c => c.key))
    const eligible = config.conditions.filter(c => {
      const s = next[c.key]
      return s && scores[c.key] && finite(scores[c.key].z) && canSubmit(s, c, input) && !chosen.has(c.key) && s.explores.length < EXPLORE_PER_HOUR
    })
    if (eligible.length) {
      const pick = eligible[Math.min(eligible.length - 1, Math.floor(input.random() * eligible.length))]
      const score = scores[pick.key]
      candidates.push({key: pick.key, z: score.z, raw: score.raw, explore: true, p_submit: pExplore / eligible.length})
    }
  }
  const blind = config.conditions.filter(c => next[c.key]?.blind).map(c => c.key)
  return {states: next, candidates, blind, blindChanged}
}

/** Count one outstanding request per submitted condition; only ranked candidates count toward the volume target. */
export function markSubmitted(states: Layer2States, candidates: readonly Candidate[], now: number, capturedAt?: number): Layer2States {
  const next = {...states}
  for (const c of candidates) {
    const s = next[c.key]
    if (!s) continue
    const submitted = {...s, inFlight: true, pendingRequests: pending(s) + 1, lastSubmitAt: now,
      ...(capturedAt === undefined ? {} : {lastSubmittedFrame: capturedAt})}
    next[c.key] = c.explore
      ? {...submitted, explores: [...s.explores, now]}
      : {...submitted, windowSubmits: s.windowSubmits + 1}
  }
  return next
}

/** Settle only this request. A confirmed yes wakes; a pending yes leaves the current awake state intact. */
export function applyVerdicts(states: Layer2States, submitted: readonly string[], results: ReadonlyArray<{key: string; verdict: Verdict; pending_confirmation?: boolean}>, now: number): Layer2States {
  const next = {...states}
  for (const key of new Set(submitted)) if (next[key]) {
    const count = Math.max(0, pending(next[key]) - 1)
    next[key] = {...next[key], inFlight: count > 0, pendingRequests: count}
  }
  for (const r of results) {
    const s = next[r.key]
    if (!s || !submitted.includes(r.key) || r.verdict !== "yes" || r.pending_confirmation === true) continue
    next[r.key] = {...s, awake: {since: now, lastAbove: now}}
  }
  return next
}

/** The submission failed in transport: free the conditions, no state change otherwise. */
export function settleFailure(states: Layer2States, submitted: readonly string[]): Layer2States {
  return applyVerdicts(states, submitted, [], 0)
}

/** Parse the submit reply; unknown verdicts are ignored. */
export function parseVerdicts(value: unknown): Array<{key: string; verdict: Verdict; pending_confirmation?: boolean}> {
  const results = object(value)?.results
  if (!Array.isArray(results)) return []
  const out: Array<{key: string; verdict: Verdict; pending_confirmation?: boolean}> = []
  for (const item of results) {
    const r = object(item)
    if (r && typeof r.key === "string" && (r.verdict === "yes" || r.verdict === "no" || r.verdict === "skipped")) out.push({key: r.key, verdict: r.verdict, ...(r.pending_confirmation === true ? {pending_confirmation: true} : {})})
  }
  return out
}

/** Sampling period: config fps capped by what the glasses can deliver, never faster than 250 ms. */
export function periodMs(configFps: number, deviceMaxFps: number, floorMs = 250): number {
  const fps = Math.max(0.1, Math.min(configFps, deviceMaxFps))
  return Math.max(floorMs, Math.round(1000 / fps))
}
