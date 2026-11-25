/** Optional ASR text partitioning only. This module neither calls a model nor
 * identifies LLM tokens. A KV service must render the complete request and
 * revalidate its own token-level common prefix before retaining any state.
 */
export type StablePrefixScope = Readonly<{
  sessionId: string
  activityId: string | null
  generation: number
  contextVersion: string
  turnId: string
}>
export type StablePrefixInput = Readonly<{
  scope: StablePrefixScope
  text: string
  revision: number
  audioTimeMs: number
}>
export type StablePrefixObservation = StablePrefixInput & Readonly<{
  caughtUp: boolean
  /** Age of the original captured PCM cut, including delivery delay. */
  sourceAgeMs?: number
}>
export const UNCALIBRATED_STABLE_PREFIX_DEFAULTS = Object.freeze({
  enabled: false,
  stableAudioMs: 200,
  retainTailCodePoints: 4,
  maxObservationGapAudioMs: 200,
  maxSourceAgeMs: 200,
  calibrated: false,
})
export type StablePrefixOptions = Readonly<{
  enabled?: boolean
  stableAudioMs?: number
  retainTailCodePoints?: number
  maxObservationGapAudioMs?: number
}>
export type StablePrefixPartition = Readonly<{
  kind: "update" | "final"
  operation: "extend" | "rollback" | "unchanged"
  scope: StablePrefixScope
  text: string
  prefix: string
  tail: string
  previousPrefix: string
  revision: number
  sourceAudioTimeMs: number
  unit: "unicode_code_point"
  requiresTokenRevalidation: true
}>
export type StablePrefixDecision = StablePrefixPartition |
  Readonly<{kind: "disabled"}> |
  Readonly<{kind: "rejected"; reason: "inactive_scope" | "scope_mismatch" | "invalid_input" | "revision_regressed" | "audio_regressed" | "revision_text_conflict"}>
export type StablePrefixRevocation = Readonly<{
  kind: "revoke"
  scope: StablePrefixScope
  previousPrefix: string
  reason: "scope_changed" | "cancelled"
}>

type Turn = {
  scope: StablePrefixScope
  key: string
  closed: boolean
  input?: StablePrefixInput
  points: string[]
  since: number[]
  prefix: string
}
function scopeKey(scope: StablePrefixScope) {
  return JSON.stringify([scope.sessionId, scope.activityId, scope.generation, scope.contextVersion, scope.turnId])
}
function validScope(scope: StablePrefixScope): boolean {
  const identifier = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256
  return !!scope && identifier(scope.sessionId) &&
    (scope.activityId === null || identifier(scope.activityId)) &&
    Number.isSafeInteger(scope.generation) && scope.generation >= 0 &&
    identifier(scope.contextVersion) && identifier(scope.turnId)
}
function commonLength(left: readonly string[], right: readonly string[]): number {
  let length = 0
  while (length < left.length && length < right.length && left[length] === right[length]) length++
  return length
}

/** Explicit begin/observe/final/cancel lifecycle; default-off and transport-free.
 * Repeated observations must use a real processed-audio clock, never wall time.
 * contextVersion must change with the rendered prompt, history, tools, images,
 * model/tokenizer or permission context. It is an identity, not a cache claim.
 */
export class StablePrefixTracker {
  private readonly enabled: boolean
  private readonly stableAudioMs: number
  private readonly retainTailCodePoints: number
  private readonly maxObservationGapAudioMs: number
  private turn?: Turn

  constructor(options: StablePrefixOptions = {}) {
    this.enabled = options.enabled === true
    this.stableAudioMs = options.stableAudioMs ?? UNCALIBRATED_STABLE_PREFIX_DEFAULTS.stableAudioMs
    this.retainTailCodePoints = options.retainTailCodePoints ?? UNCALIBRATED_STABLE_PREFIX_DEFAULTS.retainTailCodePoints
    this.maxObservationGapAudioMs = options.maxObservationGapAudioMs ?? UNCALIBRATED_STABLE_PREFIX_DEFAULTS.maxObservationGapAudioMs
    if (!Number.isFinite(this.stableAudioMs) || this.stableAudioMs <= 0 || this.stableAudioMs > 10_000 ||
        !Number.isSafeInteger(this.retainTailCodePoints) || this.retainTailCodePoints < 1 || this.retainTailCodePoints > 32_000 ||
        !Number.isFinite(this.maxObservationGapAudioMs) || this.maxObservationGapAudioMs <= 0 || this.maxObservationGapAudioMs > 200)
      throw new Error("invalid_stable_prefix_options")
  }

  /** Returns the old scope to revoke before a caller reuses a transport handle. */
  begin(scope: StablePrefixScope): StablePrefixRevocation | null {
    if (!validScope(scope)) throw new Error("invalid_stable_prefix_scope")
    if (!this.enabled) return null
    const previous = this.turn, key = scopeKey(scope)
    if (previous?.key === key) {
      if (previous.closed) throw new Error("stable_prefix_scope_closed")
      return null
    }
    if (previous?.scope.sessionId === scope.sessionId && previous.scope.activityId === scope.activityId &&
        scope.generation < previous.scope.generation) throw new Error("stable_prefix_generation_regressed")
    const revoked = previous && !previous.closed ? this.revoke(previous, "scope_changed") : null
    this.turn = {scope: Object.freeze({sessionId: scope.sessionId, activityId: scope.activityId,
      generation: scope.generation, contextVersion: scope.contextVersion, turnId: scope.turnId}),
      key, closed: false, points: [], since: [], prefix: ""}
    return revoked
  }

  observe(input: StablePrefixObservation): StablePrefixDecision {
    const rejected = this.reject(input)
    if (rejected) return rejected
    if (typeof input.caughtUp !== "boolean") return {kind: "rejected", reason: "invalid_input"}
    const turn = this.turn!, points = Array.from(input.text)
    const fresh = input.caughtUp && typeof input.sourceAgeMs === "number" && Number.isFinite(input.sourceAgeMs) &&
      input.sourceAgeMs >= 0 && input.sourceAgeMs <= UNCALIBRATED_STABLE_PREFIX_DEFAULTS.maxSourceAgeMs
    const continuous = !turn.input || input.audioTimeMs - turn.input.audioTimeMs <= this.maxObservationGapAudioMs
    const common = fresh && continuous ? commonLength(turn.points, points) : 0
    const since = points.map((_, index) => index < common ? turn.since[index] : input.audioTimeMs)
    // Freshness controls admission of new characters, not the validity of an
    // already offered literal prefix. Only an actual correction can retract it.
    const retainedLength = commonLength(Array.from(turn.prefix), points)
    let maturedLength = 0
    if (fresh && continuous && turn.input) {
      const limit = Math.max(0, points.length - this.retainTailCodePoints)
      while (maturedLength < limit && input.audioTimeMs - since[maturedLength] >= this.stableAudioMs) maturedLength++
    }
    const prefix = points.slice(0, Math.max(retainedLength, maturedLength)).join("")
    const result = this.partition(turn, input, prefix, "update")
    turn.input = Object.freeze({scope: turn.scope, text: input.text, revision: input.revision, audioTimeMs: input.audioTimeMs})
    // A stale/backlogged frame cannot contribute to a fresh stability interval.
    turn.points = fresh ? points : []
    turn.since = fresh ? since : []
    turn.prefix = prefix
    return result
  }

  /** Final never advances speculative work or waits for a stability window.
   * It retains only the literal overlap with an already offered prefix and
   * returns every remaining final character for the caller's ordinary path.
   */
  final(input: StablePrefixInput): StablePrefixDecision {
    const rejected = this.reject(input)
    if (rejected) return rejected
    const turn = this.turn!, previous = Array.from(turn.prefix), current = Array.from(input.text)
    const prefix = previous.slice(0, commonLength(previous, current)).join("")
    const result = this.partition(turn, input, prefix, "final")
    turn.closed = true
    turn.points = []; turn.since = []; turn.prefix = ""; turn.input = undefined
    return result
  }

  /** A late cancel for a previous scope cannot revoke the current one. */
  cancel(scope?: StablePrefixScope): StablePrefixRevocation | null {
    const turn = this.turn
    if (!turn || turn.closed || (scope && (!validScope(scope) || scopeKey(scope) !== turn.key))) return null
    const revoked = this.revoke(turn, "cancelled")
    turn.closed = true
    turn.points = []; turn.since = []; turn.prefix = ""; turn.input = undefined
    return revoked
  }

  private reject(input: StablePrefixInput): Exclude<StablePrefixDecision, StablePrefixPartition> | null {
    if (!this.enabled) return {kind: "disabled"}
    if (!input || !validScope(input.scope) || typeof input.text !== "string" || input.text.length > 32_000 ||
        !Number.isSafeInteger(input.revision) || input.revision < 0 || !Number.isFinite(input.audioTimeMs) ||
        input.audioTimeMs < 0 || input.audioTimeMs > Number.MAX_SAFE_INTEGER)
      return {kind: "rejected", reason: "invalid_input"}
    const turn = this.turn
    if (!turn || turn.closed) return {kind: "rejected", reason: "inactive_scope"}
    if (scopeKey(input.scope) !== turn.key) return {kind: "rejected", reason: "scope_mismatch"}
    if (turn.input) {
      if (input.revision < turn.input.revision) return {kind: "rejected", reason: "revision_regressed"}
      if (input.audioTimeMs < turn.input.audioTimeMs) return {kind: "rejected", reason: "audio_regressed"}
      if (input.revision === turn.input.revision && input.text !== turn.input.text)
        return {kind: "rejected", reason: "revision_text_conflict"}
    }
    return null
  }

  private partition(turn: Turn, input: StablePrefixInput, prefix: string, kind: "update" | "final"): StablePrefixPartition {
    const previousPrefix = turn.prefix
    return Object.freeze({kind, scope: turn.scope, text: input.text, prefix, tail: input.text.slice(prefix.length), previousPrefix,
      operation: prefix === previousPrefix ? "unchanged" : prefix.startsWith(previousPrefix) ? "extend" : "rollback",
      revision: input.revision, sourceAudioTimeMs: input.audioTimeMs,
      unit: "unicode_code_point", requiresTokenRevalidation: true})
  }

  private revoke(turn: Turn, reason: StablePrefixRevocation["reason"]): StablePrefixRevocation {
    return Object.freeze({kind: "revoke", scope: turn.scope, previousPrefix: turn.prefix, reason})
  }
}
