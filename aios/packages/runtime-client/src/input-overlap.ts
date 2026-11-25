import {defaultRuntimeTimers, type RuntimeTimers} from "./types.js";
import {RuntimeClientError} from "./errors.js"
export type InputScope = Readonly<{sessionId: string; activityId: string | null; generation: number}>
export type InputImageRef = Readonly<{ref: string; version: number; sha256?: string}>
export type InputSnapshot = Readonly<{
  scope: InputScope
  turnId: string
  revision: number
  audioTimeMs: number
  text: string
  imageRefs: readonly InputImageRef[]
}>
export type CandidateCapabilities = Readonly<{inputCandidates: boolean; chatCandidatesOnly: boolean; activityCandidates?: boolean}>
export interface InputCandidateTransport<Result = unknown> {
  /** Wait for cancelled speculative HTTP and its late-candidate cleanup, never a formal Run. */
  whenPreparationIdle?(signal: AbortSignal): Promise<void>
  prepare(snapshot: InputSnapshot, signal: AbortSignal): Promise<string | null>
  cancel(candidateId: string): Promise<void> | void
  /** null means one ordinary submission; the transport must preserve turnId idempotency. */
  confirm(candidateId: string | null, finalSnapshot: InputSnapshot, signal: AbortSignal): Promise<Result>
}

export const UNCALIBRATED_ENDPOINT_DEFAULTS = Object.freeze({
  calibrated: false as const,
  stablePartialMs: 200,
  eagerSilenceMs: 200,
  eagerProbability: 0.7,
  confirmedSilenceMs: 350,
  confirmedProbability: 0.9,
  fallbackSilenceMs: 850,
})
export type EndpointThresholds = {
  readonly [Key in Exclude<keyof typeof UNCALIBRATED_ENDPOINT_DEFAULTS, "calibrated">]: number
}
export type EndpointPhase = "listening" | "eager" | "confirmed"
/** Opt-in private preparation policy, not a final-endpoint threshold. Uncalibrated. */
export type SilencePreparationPolicy = Readonly<{silenceMs: number; reserveAttempts: number}>
export type PreparationSource = "anticipation" | "silence" | "endpoint"
export type EndpointObservation = {
  scope: InputScope
  turnId: string
  revision: number
  audioTimeMs: number
  /** Omit when native VAD has not provided a measured silence duration. */
  silenceMs?: number
  probabilityComplete: number | null
  speaking: boolean
  caughtUp: boolean
  /** Current real PCM cut age, including the bridge queue; absent means unknown. */
  sourceAgeMs?: number
}

/** A causal prediction about timing only, never predicted words or a final endpoint.
 * expiresAtMs uses the same monotonic clock as the coordinator's `now` option.
 * Both deadlines must be fixed from the source observation, not prediction completion.
 */
export type AnticipationHint = Readonly<{
  scope: InputScope
  turnId: string
  revision: number
  audioTimeMs: number
  validUntilAudioTimeMs: number
  expiresAtMs: number
  caughtUp: boolean
}>
/** A provisional decode of already captured audio; never a main ASR revision.
 * Source audio excludes synthetic decoder padding. sourceAgeMs includes native
 * computation and bridge queue time, measured from the original captured cut.
 */
export type InputHypothesis = Readonly<{
  scope: InputScope
  turnId: string
  hypothesisId: string
  sourceRevision: number
  sourceFingerprint: string
  sourceAudioTimeMs: number
  sourceAgeMs: number
  text: string
}>
type AnticipationLease = Readonly<{validUntilAudioTimeMs: number; expiresAtMs: number}>
const MAX_ANTICIPATION_MS = 1500
const MAX_ANTICIPATION_AUDIO_AGE_MS = 200
const SHADOW_SILENCE_MS = 200

type Hypothesis = {
  id: string
  input: InputSnapshot
  fingerprint: string
  basisRevision: number
  basisFingerprint: string
  silenceGeneration: number
  sourceAudioTimeMs: number
  admissionExpiresAt: number
  attempted: boolean
  timer?: unknown
}

type Candidate = {id: string; fingerprint: string; expiresAt: number; timer: unknown; anticipation?: AnticipationLease; source: PreparationSource; hypothesis?: Hypothesis}
type Turn<Result> = {
  scope: InputScope
  turnId: string
  input?: InputSnapshot
  fingerprint?: string
  stableSinceAudioMs: number
  textStableSinceAudioMs: number
  audioTimeMs: number
  attempts: number
  nonSilenceAttempts: number
  status: "listening" | "confirming" | "confirmed" | "failed" | "cancelled"
  phase: EndpointPhase
  anticipation?: AnticipationLease
  anticipationTimer?: unknown
  latestHintAudioMs: number
  attemptedAnticipationFingerprint?: string
  caughtUp: boolean
  observedAtMs?: number
  speaking?: boolean
  silenceMs?: number
  silenceKnown: boolean
  silenceGeneration: number
  attemptedSilenceKey?: string
  hypothesis?: Hypothesis
  hypothesisIds: Set<string>
  latestHypothesisAudioMs: number
  candidate?: Candidate
  materialFingerprint?: string
  attemptedMaterialFingerprint?: string
  finalFingerprint?: string
  finalPromise?: Promise<Result>
  confirmation?: AbortController
}
type Flight<Result> = {
  turn: Turn<Result>
  fingerprint: string
  abort: AbortController
  startedAt: number
  settled: Promise<void>
  timer?: unknown
  anticipation?: AnticipationLease
  source?: PreparationSource
  hypothesis?: Hypothesis
}

function scopeKey(scope: InputScope) {return JSON.stringify([scope.sessionId, scope.activityId, scope.generation])}
/** Exact text, image order, versions and hashes; no normalization or predicted words. */
export function inputFingerprint(input: InputSnapshot): string {
  return JSON.stringify([input.text, input.imageRefs.map(image => [image.ref, image.version, image.sha256 ?? null])])
}
function validateScope(scope: InputScope) {
  if (!scope.sessionId || (scope.activityId !== null && !scope.activityId) ||
      !Number.isSafeInteger(scope.generation) || scope.generation < 0) throw new Error("invalid_input_scope")
}
function freezeInput(input: InputSnapshot): InputSnapshot {
  validateScope(input.scope)
  if (!input.turnId || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
      !Number.isFinite(input.audioTimeMs) || input.audioTimeMs < 0 || typeof input.text !== "string" ||
      input.text.length > 32_000 || input.imageRefs.length > 16 || input.imageRefs.some(image =>
        !image.ref || !Number.isSafeInteger(image.version) || image.version < 0 ||
        (image.sha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(image.sha256)))) throw new Error("invalid_input_snapshot")
  return Object.freeze({...input, scope: Object.freeze({...input.scope}), imageRefs: Object.freeze(input.imageRefs.map(image => Object.freeze({...image})))})
}

/** Beta client policy only; all candidate execution and final validation remain server-owned. */
export class InputOverlapCoordinator<Result = unknown> {
  readonly thresholds: EndpointThresholds
  readonly silencePreparation?: SilencePreparationPolicy
  readonly calibrated = false
  private capabilities: CandidateCapabilities | null
  private turn?: Turn<Result>
  private flight?: Flight<Result>
  private cancelling = 0
  private cancellationFailed = false
  private readonly now: () => number
  private readonly prepareTimeoutMs: number
  private readonly finalWaitMs: number
  private readonly candidateTtlMs: number
  private readonly maxPreparationAttempts: number
  // A bounded receipt cache prevents accidental begin/final retries from duplicating submission.
  private readonly finals = new Map<string, {fingerprint: string; promise: Promise<Result>}>()

  private readonly timers: RuntimeTimers

  constructor(private readonly options: {
    timers?: RuntimeTimers
    transport: InputCandidateTransport<Result>
    capabilities?: CandidateCapabilities | null
    thresholds?: Partial<EndpointThresholds>
    silencePreparation?: SilencePreparationPolicy
    /** Separate provisional ASR input. Never replaces the main partial. Disabled by default. */
    shadowHypotheses?: boolean
    /** Hard per-turn cap, including failed admitted requests. Defaults to 3; at most 8. */
    maxPreparationAttempts?: number
    prepareMaterials?: (snapshot: InputSnapshot, signal: AbortSignal) => Promise<void>
    prepareTimeoutMs?: number
    finalWaitMs?: number
    candidateTtlMs?: number
    now?: () => number
    diagnostic?: (event: {sessionId: string; turnId: string; phase: string; reason: string; candidateId?: string}) => void
    error?: (error: unknown) => void
  }) {
    this.timers = options.timers ?? defaultRuntimeTimers
    const {calibrated: _, ...thresholds} = UNCALIBRATED_ENDPOINT_DEFAULTS
    this.thresholds = Object.freeze({...thresholds, ...options.thresholds})
    this.maxPreparationAttempts = options.maxPreparationAttempts ?? 3
    if (!Number.isSafeInteger(this.maxPreparationAttempts) || this.maxPreparationAttempts < 1 || this.maxPreparationAttempts > 8) {
      throw new Error("invalid_preparation_attempt_limit")
    }
    if (options.silencePreparation) {
      const policy = options.silencePreparation
      if (!Number.isSafeInteger(policy.silenceMs) || policy.silenceMs < 1 || policy.silenceMs > 850 ||
          !Number.isSafeInteger(policy.reserveAttempts) || policy.reserveAttempts < 0 || policy.reserveAttempts > this.maxPreparationAttempts) {
        throw new Error("invalid_silence_preparation_policy")
      }
      this.silencePreparation = Object.freeze({...policy})
    }
    const t = this.thresholds
    if (![t.stablePartialMs, t.eagerSilenceMs, t.confirmedSilenceMs, t.fallbackSilenceMs].every(value => Number.isFinite(value) && value >= 0) ||
        ![t.eagerProbability, t.confirmedProbability].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
        t.eagerSilenceMs > t.confirmedSilenceMs || t.confirmedSilenceMs > t.fallbackSilenceMs ||
        t.eagerProbability > t.confirmedProbability) throw new Error("invalid_uncalibrated_thresholds")
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? 1500
    this.finalWaitMs = options.finalWaitMs ?? 150
    this.candidateTtlMs = options.candidateTtlMs ?? 15_000
    if (!Number.isSafeInteger(this.prepareTimeoutMs) || this.prepareTimeoutMs < 1 || this.prepareTimeoutMs > 15_000 ||
        !Number.isSafeInteger(this.finalWaitMs) || this.finalWaitMs < 0 || this.finalWaitMs > 15_000 ||
        !Number.isSafeInteger(this.candidateTtlMs) || this.candidateTtlMs < 1 || this.candidateTtlMs > 15_000) throw new Error("invalid_preparation_bounds")
    this.now = options.now ?? (() => performance.now())
    this.capabilities = options.capabilities ? Object.freeze({...options.capabilities}) : null
  }

  begin(scope: InputScope, turnId: string) {
    validateScope(scope)
    if (!turnId) throw new Error("turn_id_required")
    if (this.turn?.turnId === turnId && scopeKey(this.turn.scope) === scopeKey(scope)) return
    this.cancel()
    this.turn = {scope: Object.freeze({...scope}), turnId, stableSinceAudioMs: 0, textStableSinceAudioMs: 0, audioTimeMs: 0,
      attempts: 0, nonSilenceAttempts: 0, status: "listening", phase: "listening", latestHintAudioMs: -1, caughtUp: false,
      silenceKnown: false, silenceGeneration: 0, hypothesisIds: new Set(), latestHypothesisAudioMs: -1}
    this.diagnostic(this.turn, "observation", "turn_started")
  }

  setCapabilities(capabilities: CandidateCapabilities | null) {
    if (JSON.stringify(capabilities) === JSON.stringify(this.capabilities)) return
    this.capabilities = capabilities ? Object.freeze({...capabilities}) : null
    if (this.turn) this.invalidate(this.turn, false, "capabilities_changed")
  }

  snapshot() {
    const turn = this.turn
    return turn ? {scope: turn.scope, turnId: turn.turnId, revision: turn.input?.revision ?? null,
      status: turn.status, endpoint: turn.phase, attempts: turn.attempts, candidateId: turn.candidate?.id ?? null,
      nonSilenceAttempts: turn.nonSilenceAttempts, candidateSource: turn.candidate?.source ?? null,
      candidateInputOrigin: turn.candidate ? turn.candidate.hypothesis ? "shadow_asr" as const : "main" as const : null,
      hypothesisId: turn.hypothesis?.id ?? null,
      preparationInFlight: !!this.flight, materialPrepared: turn.materialFingerprint === turn.fingerprint && !!turn.fingerprint,
      calibrated: false as const} : null
  }

  partial(raw: InputSnapshot): boolean {
    const input = freezeInput(raw), turn = this.match(input.scope, input.turnId)
    if (!turn || turn.status !== "listening" || (turn.input && input.revision <= turn.input.revision) || input.audioTimeMs < turn.audioTimeMs) return false
    this.updateInput(turn, input)
    turn.caughtUp = false
    // The paired endpoint observation supplies caughtUp and the received-audio clock.
    this.maybePrepare(turn, false, false)
    return true
  }

  /** The clock advances only with received audio. Wall-time stalls do not prove stability. */
  endpoint(observation: EndpointObservation): EndpointPhase {
    const turn = this.match(observation.scope, observation.turnId)
    if (!turn || turn.status !== "listening" || !turn.input || observation.revision !== turn.input.revision ||
        !Number.isFinite(observation.audioTimeMs) || observation.audioTimeMs < turn.audioTimeMs ||
        (observation.silenceMs !== undefined && (!Number.isSafeInteger(observation.silenceMs) || observation.silenceMs < 0 ||
          ((this.silencePreparation || this.options.shadowHypotheses) && (observation.silenceMs > observation.audioTimeMs || (observation.speaking && observation.silenceMs > 0))))) ||
        (observation.probabilityComplete !== null && (!Number.isFinite(observation.probabilityComplete) ||
          observation.probabilityComplete < 0 || observation.probabilityComplete > 1))) return "listening"
    turn.audioTimeMs = observation.audioTimeMs
    const resumed = turn.speaking === false && observation.speaking
    if (resumed) turn.silenceGeneration++
    turn.speaking = observation.speaking
    turn.silenceMs = observation.silenceMs
    if (observation.silenceMs !== undefined) turn.silenceKnown = true
    turn.caughtUp = observation.caughtUp
    // Preserve the source cut's age across asynchronous cleanup waits. A fresh
    // callback must not make already old PCM appear newly observed.
    turn.observedAtMs = observation.sourceAgeMs === undefined ? this.now() :
      Number.isFinite(observation.sourceAgeMs) && observation.sourceAgeMs >= 0 ? this.now() - observation.sourceAgeMs : undefined
    if (turn.anticipation && !this.anticipationValid(turn, turn.anticipation)) this.expireAnticipation(turn)
    const anticipated = !!turn.anticipation || !!turn.candidate?.anticipation
    const silenceWork = !!turn.hypothesis || turn.candidate?.source === "silence" || (this.flight?.turn === turn && this.flight.source === "silence")
    const boundedBacklog = Number.isFinite(observation.sourceAgeMs) && observation.sourceAgeMs! >= 0 &&
      observation.sourceAgeMs! <= MAX_ANTICIPATION_AUDIO_AGE_MS
    const keepsAnticipation = anticipated && (observation.caughtUp || boundedBacklog) && !resumed &&
      (!this.silencePreparation || this.fresh(turn))
    const keepsSilenceWork = silenceWork && !observation.speaking && (observation.caughtUp || boundedBacklog) && this.fresh(turn)
    if ((anticipated && !keepsAnticipation) || (silenceWork && !keepsSilenceWork)) this.invalidate(turn, false, "observation_invalidated")
    if (observation.speaking) {
      // Only an explicit, unexpired timing hint can survive ongoing speech.
      // The ordinary endpoint path retains its resumed-speech cancellation.
      if (!keepsAnticipation) this.invalidate(turn, false, "speech_resumed")
      turn.stableSinceAudioMs = observation.audioTimeMs
      if (keepsAnticipation) this.maybePrepare(turn)
      return turn.phase = "listening"
    }
    if (!observation.caughtUp || !this.stable(turn)) {
      if (keepsAnticipation || this.silencePreparation || turn.hypothesis) this.maybePrepare(turn)
      return turn.phase = "listening"
    }
    const t = this.thresholds, probability = observation.probabilityComplete
    if (observation.silenceMs !== undefined && (observation.silenceMs >= t.fallbackSilenceMs ||
        (probability !== null && probability >= t.confirmedProbability && observation.silenceMs >= t.confirmedSilenceMs))) {
      turn.phase = "confirmed"
    } else if (observation.silenceMs !== undefined && probability !== null && probability >= t.eagerProbability && observation.silenceMs >= t.eagerSilenceMs) {
      turn.phase = "eager"
    } else turn.phase = "listening"
    // Stable transcription is enough for local materials, but model inference
    // also needs a current endpoint hint. Long stable prefixes are not turns.
    this.maybePrepare(turn, turn.phase !== "listening")
    return turn.phase
  }

  /** Retain a causal timing window, using only the latest real partial for candidates.
   * Returns true when preparation is scheduled (possibly waiting for HTTP cleanup).
   * A valid hint arriving before text stability remains pending even when this returns false.
   */
  anticipation(hint: AnticipationHint): boolean {
    const turn = this.match(hint.scope, hint.turnId), now = this.now()
    if (!turn || turn.status !== "listening" || !turn.input || !Number.isSafeInteger(hint.revision) ||
        hint.revision < 0 || hint.revision > turn.input.revision ||
        hint.caughtUp !== true || !turn.caughtUp || !Number.isFinite(hint.audioTimeMs) || hint.audioTimeMs < 0 ||
        hint.audioTimeMs > turn.audioTimeMs || turn.audioTimeMs - hint.audioTimeMs > MAX_ANTICIPATION_AUDIO_AGE_MS ||
        !Number.isFinite(hint.validUntilAudioTimeMs) || hint.validUntilAudioTimeMs <= turn.audioTimeMs ||
        hint.validUntilAudioTimeMs - hint.audioTimeMs > MAX_ANTICIPATION_MS ||
        !Number.isFinite(hint.expiresAtMs) || hint.expiresAtMs <= now || hint.expiresAtMs - now > MAX_ANTICIPATION_MS) return false
    // Repeated callbacks, including later hints in the same window, never renew it.
    if (hint.audioTimeMs <= turn.latestHintAudioMs) return false
    turn.latestHintAudioMs = hint.audioTimeMs
    if (turn.anticipation && this.anticipationValid(turn, turn.anticipation)) return false
    if (turn.anticipation) this.expireAnticipation(turn)
    const lease = Object.freeze({validUntilAudioTimeMs: hint.validUntilAudioTimeMs, expiresAtMs: hint.expiresAtMs})
    turn.anticipation = lease
    turn.attemptedAnticipationFingerprint = undefined
    turn.anticipationTimer = this.timers.setTimeout(() => {
      if (turn.anticipation === lease) this.expireAnticipation(turn)
    }, Math.max(1, lease.expiresAtMs - now))
    return this.maybePrepare(turn)
  }

  /** Accept an independently sourced alternative without publishing or editing
   * main ASR text. true means accepted/queued, not a ready Runtime candidate.
   */
  offerHypothesis(value: InputHypothesis): boolean {
    const turn = this.match(value.scope, value.turnId), now = this.now()
    if (this.options.shadowHypotheses !== true || !turn || turn.status !== "listening" || !turn.input ||
        this.cancellationFailed || this.capabilities?.inputCandidates !== true ||
        (turn.scope.activityId && this.capabilities.chatCandidatesOnly) || !this.hasCandidateBudget(turn, "silence") ||
        typeof value.hypothesisId !== "string" || !value.hypothesisId || value.hypothesisId.length > 128 ||
        turn.hypothesisIds.has(value.hypothesisId) || turn.hypothesisIds.size >= 64 ||
        !Number.isSafeInteger(value.sourceRevision) || value.sourceRevision !== turn.input.revision ||
        value.sourceFingerprint !== turn.fingerprint ||
        !Number.isSafeInteger(value.sourceAudioTimeMs) || value.sourceAudioTimeMs < turn.input.audioTimeMs ||
        value.sourceAudioTimeMs <= turn.latestHypothesisAudioMs || value.sourceAudioTimeMs > turn.audioTimeMs ||
        turn.audioTimeMs - value.sourceAudioTimeMs > MAX_ANTICIPATION_AUDIO_AGE_MS ||
        !Number.isFinite(value.sourceAgeMs) || value.sourceAgeMs < 0 || value.sourceAgeMs > MAX_ANTICIPATION_AUDIO_AGE_MS ||
        !turn.caughtUp || !this.fresh(turn) || turn.speaking !== false || turn.silenceMs === undefined ||
        turn.silenceMs - (turn.audioTimeMs - value.sourceAudioTimeMs) < SHADOW_SILENCE_MS ||
        typeof value.text !== "string" || !value.text.trim() || value.text.length > 32_000) return false
    const input = freezeInput({...turn.input, text: value.text, audioTimeMs: value.sourceAudioTimeMs})
    const fingerprint = inputFingerprint(input)
    if (fingerprint === turn.fingerprint || fingerprint === turn.hypothesis?.fingerprint) return false
    const hypothesis: Hypothesis = {id: value.hypothesisId, input, fingerprint,
      basisRevision: turn.input.revision, basisFingerprint: turn.fingerprint!, silenceGeneration: turn.silenceGeneration,
      sourceAudioTimeMs: value.sourceAudioTimeMs, admissionExpiresAt: now + MAX_ANTICIPATION_AUDIO_AGE_MS - value.sourceAgeMs,
      attempted: false}
    // One shared slot: cleanup of the previous main/shadow candidate owns the
    // gate until acknowledged. This cannot create a second coordinator budget.
    this.invalidate(turn, true, "hypothesis_changed")
    turn.hypothesis = hypothesis
    turn.hypothesisIds.add(value.hypothesisId)
    turn.latestHypothesisAudioMs = value.sourceAudioTimeMs
    hypothesis.timer = this.timers.setTimeout(() => {
      if (turn.hypothesis === hypothesis && !hypothesis.attempted) {
        this.clearHypothesis(turn)
        if (this.flight?.hypothesis === hypothesis) this.flight.abort.abort()
      }
    }, Math.max(1, hypothesis.admissionExpiresAt - now))
    this.maybePrepare(turn)
    return true
  }

  /** A confirmed endpoint is only a hint; only final ASR text can submit a Run. */
  final(raw: InputSnapshot): Promise<Result> {
    let input: InputSnapshot
    try {input = freezeInput(raw)} catch (error) {return Promise.reject(error)}
    const fingerprint = inputFingerprint(input), receiptKey = this.receiptKey(input)
    const receipt = this.finals.get(receiptKey)
    if (receipt) return receipt.fingerprint === fingerprint ? receipt.promise : Promise.reject(new Error("conflicting_final_input"))
    const turn = this.match(input.scope, input.turnId)
    if (!turn || turn.status !== "listening" || (turn.input && input.revision < turn.input.revision) || input.audioTimeMs < turn.audioTimeMs) {
      return Promise.reject(new Error("stale_final_input"))
    }
    if (!input.text.trim() && !input.imageRefs.length) return Promise.reject(new Error("empty_final_input"))
    // A final may match the private shadow input while differing from the main
    // partial. Choose that exact ready receipt before updating authoritative ASR.
    const candidate = turn.candidate
    if (candidate?.hypothesis && candidate.fingerprint === fingerprint && candidate.expiresAt > this.now() &&
        this.hypothesisBasisValid(turn, candidate.hypothesis)) {
      turn.input = input
      turn.fingerprint = fingerprint
      turn.audioTimeMs = input.audioTimeMs
    } else this.updateInput(turn, input)
    this.clearAnticipation(turn)
    this.clearHypothesis(turn)
    turn.status = "confirming"
    turn.finalFingerprint = fingerprint
    turn.confirmation = new AbortController()
    const promise = this.confirm(turn, input)
    turn.finalPromise = promise
    this.finals.set(receiptKey, {fingerprint, promise})
    while (this.finals.size > 1000) this.finals.delete(this.finals.keys().next().value!)
    return promise
  }

  cancel(reason = "caller_cancel") {
    if (!this.turn) return
    this.invalidate(this.turn, false, reason)
    this.turn.confirmation?.abort()
    this.turn.status = "cancelled"
  }

  private receiptKey(input: InputSnapshot) {return `${scopeKey(input.scope)}:${input.turnId}`}
  private match(scope: InputScope, turnId: string) {
    return this.turn?.turnId === turnId && scopeKey(this.turn.scope) === scopeKey(scope) ? this.turn : undefined
  }
  private stable(turn: Turn<Result>, anticipation = false) {
    return !!turn.input && (!!turn.input.text.trim() || !!turn.input.imageRefs.length) &&
      turn.audioTimeMs - (anticipation ? turn.textStableSinceAudioMs : turn.stableSinceAudioMs) >= this.thresholds.stablePartialMs
  }
  private fresh(turn: Turn<Result>) {
    if (turn.observedAtMs === undefined) return false
    const age = this.now() - turn.observedAtMs
    return age >= 0 && age <= MAX_ANTICIPATION_AUDIO_AGE_MS
  }
  private silenceAllowsPreparation(turn: Turn<Result>) {
    return !!this.silencePreparation && turn.speaking === false && turn.silenceMs !== undefined &&
      turn.silenceMs >= this.silencePreparation.silenceMs
  }
  private silenceKey(turn: Turn<Result>) {return `${turn.silenceGeneration}:${turn.fingerprint}`}
  private hypothesisBasisValid(turn: Turn<Result>, hypothesis: Hypothesis) {
    return this.turn === turn && turn.input?.revision === hypothesis.basisRevision &&
      turn.fingerprint === hypothesis.basisFingerprint && turn.silenceGeneration === hypothesis.silenceGeneration
  }
  private hypothesisAdmissionValid(turn: Turn<Result>, hypothesis: Hypothesis) {
    return this.hypothesisBasisValid(turn, hypothesis) && this.now() <= hypothesis.admissionExpiresAt &&
      turn.caughtUp && this.fresh(turn) && turn.speaking === false && turn.silenceMs !== undefined &&
      turn.audioTimeMs >= hypothesis.sourceAudioTimeMs &&
      turn.audioTimeMs - hypothesis.sourceAudioTimeMs <= MAX_ANTICIPATION_AUDIO_AGE_MS &&
      turn.silenceMs - (turn.audioTimeMs - hypothesis.sourceAudioTimeMs) >= SHADOW_SILENCE_MS
  }
  private hasCandidateBudget(turn: Turn<Result>, source: PreparationSource | undefined) {
    const reserved = this.silencePreparation && turn.silenceKnown ? this.silencePreparation.reserveAttempts : 0
    return turn.attempts < this.maxPreparationAttempts &&
      (source === "silence" || turn.nonSilenceAttempts < this.maxPreparationAttempts - reserved)
  }
  private anticipationFor(turn: Turn<Result>) {
    return turn.anticipation
  }
  private anticipationValid(turn: Turn<Result>, anticipation: AnticipationLease) {
    return anticipation.expiresAtMs > this.now() && anticipation.validUntilAudioTimeMs > turn.audioTimeMs
  }
  private updateInput(turn: Turn<Result>, input: InputSnapshot) {
    // Shadow ownership is stricter than a timing-only VAP hint. A new real
    // revision revokes it even when the new words happen to equal the hypothesis.
    if (turn.hypothesis && input.revision !== turn.hypothesis.basisRevision) this.invalidate(turn, true, "revision_changed")
    const fingerprint = inputFingerprint(input)
    if (fingerprint !== turn.fingerprint) {
      // A timing forecast does not authorize old words. Rebuild from this new
      // exact text, but image edits revoke the window as well as the candidate.
      const sameImages = !!turn.input && inputFingerprint({...turn.input, text: ""}) === inputFingerprint({...input, text: ""})
      this.invalidate(turn, sameImages, "input_changed")
      turn.stableSinceAudioMs = input.audioTimeMs
      turn.textStableSinceAudioMs = input.audioTimeMs
      turn.phase = "listening"
    }
    turn.input = input
    turn.fingerprint = fingerprint
    turn.audioTimeMs = input.audioTimeMs
    const anticipation = this.anticipationFor(turn)
    if (anticipation && !this.anticipationValid(turn, anticipation)) this.expireAnticipation(turn)
  }
  private report(error: unknown) {try {this.options.error?.(error)} catch {}}
  private cancelCandidate(id: string) {
    this.cancelling++
    try {
      void Promise.resolve(this.options.transport.cancel(id)).catch(error => {
        this.cancellationFailed = true
        this.report(error)
        if (this.turn) this.clearAnticipation(this.turn)
      }).finally(() => {
        this.cancelling--
        if (this.turn && (this.turn.anticipation || this.turn.hypothesis || this.silencePreparation)) this.maybePrepare(this.turn)
      })
    } catch (error) {
      this.cancelling--
      this.cancellationFailed = true
      this.report(error)
      if (this.turn) this.clearAnticipation(this.turn)
    }
  }
  private clearAnticipation(turn: Turn<Result>) {
    this.timers.clearTimeout(turn.anticipationTimer)
    turn.anticipationTimer = undefined
    turn.anticipation = undefined
    turn.attemptedAnticipationFingerprint = undefined
  }
  private clearHypothesis(turn: Turn<Result>) {
    this.timers.clearTimeout(turn.hypothesis?.timer)
    turn.hypothesis = undefined
  }
  private expireAnticipation(turn: Turn<Result>) {
    this.clearAnticipation(turn)
    // The forecast bounds admission, not an already acknowledged candidate's
    // original TTL. An unfinished prepare retains its original short deadline.
    if (this.flight?.turn === turn && this.flight.anticipation) this.flight.abort.abort()
  }
  private diagnostic(turn: Turn<Result>, phase: string, reason: string, candidateId?: string) {
    try {this.options.diagnostic?.({sessionId: turn.scope.sessionId, turnId: turn.turnId, phase, reason, candidateId})} catch {}
  }
  private invalidate(turn: Turn<Result>, preserveAnticipation = false, reason = "invalidated") {
    if (turn.candidate || this.flight?.turn === turn) this.diagnostic(turn, "cancel", reason, turn.candidate?.id)
    if (!preserveAnticipation) this.clearAnticipation(turn)
    this.clearHypothesis(turn)
    if (turn.candidate) {
      this.timers.clearTimeout(turn.candidate.timer)
      this.cancelCandidate(turn.candidate.id)
      turn.candidate = undefined
    }
    turn.materialFingerprint = undefined
    if (this.flight?.turn === turn) this.flight.abort.abort()
  }

  private maybePrepare(turn: Turn<Result>, endpointAllowsCandidate = false, useAnticipation = true): boolean {
    let anticipation = useAnticipation ? this.anticipationFor(turn) : undefined
    if (anticipation && !this.anticipationValid(turn, anticipation)) {
      this.expireAnticipation(turn)
      anticipation = undefined
    }
    // A measured pause is an independent admission source. It cannot renew a
    // VAP lease, and it need not wait for TurnSense to confirm an endpoint.
    const silence = useAnticipation && this.silenceAllowsPreparation(turn)
    let hypothesis = useAnticipation ? turn.hypothesis : undefined
    if (hypothesis && (!this.hypothesisBasisValid(turn, hypothesis) ||
        (!hypothesis.attempted && (this.now() > hypothesis.admissionExpiresAt ||
          turn.audioTimeMs - hypothesis.sourceAudioTimeMs > MAX_ANTICIPATION_AUDIO_AGE_MS)))) {
      this.clearHypothesis(turn)
      if (this.flight?.hypothesis === hypothesis) this.flight.abort.abort()
      hypothesis = undefined
    }
    // Consult the injected monotonic clock as well as the expiry timer. This also
    // keeps replay and suspended callers from retaining an expired candidate.
    if (turn.candidate && turn.candidate.expiresAt <= this.now()) {
      this.timers.clearTimeout(turn.candidate.timer)
      this.diagnostic(turn, "cancel", "ttl_expired", turn.candidate.id)
      this.cancelCandidate(turn.candidate.id)
      turn.candidate = undefined
    }
    if (this.turn !== turn || turn.status !== "listening" || this.flight || this.cancelling || this.cancellationFailed ||
        turn.candidate || !turn.caughtUp || !this.stable(turn, !!anticipation || silence || !!hypothesis)) return false
    const source: PreparationSource | undefined = silence || hypothesis ? "silence" : anticipation ? "anticipation" : endpointAllowsCandidate ? "endpoint" : undefined
    const silenceKey = this.silenceKey(turn)
    const allowed = hypothesis ? !hypothesis.attempted && this.hypothesisAdmissionValid(turn, hypothesis) :
      source === "silence" ? this.fresh(turn) && turn.attemptedSilenceKey !== silenceKey :
      source === "anticipation" ? this.fresh(turn) && turn.attemptedAnticipationFingerprint !== turn.fingerprint : source === "endpoint"
    // Until a caller actually supplies native VAD timing, keep the legacy VAP
    // budget. A known zero is real timing and activates the opt-in reservation.
    const candidates = allowed && this.hasCandidateBudget(turn, source) && this.capabilities?.inputCandidates === true &&
      (!turn.scope.activityId || this.capabilities.chatCandidatesOnly === false)
    const materials = !!this.options.prepareMaterials && turn.materialFingerprint !== turn.fingerprint &&
      (!this.silencePreparation || turn.attemptedMaterialFingerprint !== turn.fingerprint)
    if ((!candidates && !materials) || ((anticipation || hypothesis) && !candidates)) return false
    const input = hypothesis?.input ?? turn.input!, fingerprint = hypothesis?.fingerprint ?? turn.fingerprint!
    const startedAt = this.now()
    if (source !== "anticipation") anticipation = undefined
    if (anticipation && (anticipation.expiresAtMs <= startedAt || anticipation.validUntilAudioTimeMs <= turn.audioTimeMs)) return false
    const flight: Flight<Result> = {turn, fingerprint, abort: new AbortController(), startedAt, settled: Promise.resolve(), anticipation,
      ...(candidates ? {source, hypothesis} : {})}
    this.flight = flight
    flight.timer = this.timers.setTimeout(() => flight.abort.abort(), Math.min(this.prepareTimeoutMs, this.candidateTtlMs,
      anticipation ? anticipation.expiresAtMs - flight.startedAt : Infinity))
    const valid = () => this.turn === turn && ["listening", "confirming"].includes(turn.status) &&
      !flight.abort.signal.aborted && (hypothesis ? turn.hypothesis === hypothesis && this.hypothesisBasisValid(turn, hypothesis) : turn.fingerprint === fingerprint) &&
      this.now() - flight.startedAt < this.candidateTtlMs &&
      (!anticipation || this.anticipationValid(turn, anticipation))
    flight.settled = (async () => {
      try {
        if (!candidates) {
          turn.attemptedMaterialFingerprint = fingerprint
          await this.options.prepareMaterials!(input, flight.abort.signal)
          if (valid()) turn.materialFingerprint = fingerprint
          return
        }
        if (this.options.transport.whenPreparationIdle) {
          await this.options.transport.whenPreparationIdle(flight.abort.signal)
          if (!valid() || !turn.caughtUp || !this.fresh(turn) || !this.hasCandidateBudget(turn, source) ||
              (hypothesis ? !this.hypothesisAdmissionValid(turn, hypothesis) : source === "silence" && !this.silenceAllowsPreparation(turn))) return
        }
        // Waiting for an old HTTP response and DELETE does not spend the budget.
        turn.attempts++
        if (source !== "silence") turn.nonSilenceAttempts++
        else if (!hypothesis) turn.attemptedSilenceKey = silenceKey
        if (hypothesis) {
          hypothesis.attempted = true
          this.timers.clearTimeout(hypothesis.timer)
        }
        if (anticipation) turn.attemptedAnticipationFingerprint = fingerprint
        this.diagnostic(turn, "prepare", source ?? "unknown")
        const id = await this.options.transport.prepare(input, flight.abort.signal)
        if (id === null) return
        if (!id || typeof id !== "string") throw new Error("invalid_candidate_identity")
        if (!valid()) {this.diagnostic(turn, "cancel", "late_receipt", id);this.cancelCandidate(id);return}
        const expiresAt = flight.startedAt + this.candidateTtlMs
        const candidate: Candidate = {id, fingerprint, expiresAt, anticipation, source: source!, hypothesis, timer: this.timers.setTimeout(() => {
          if (turn.candidate !== candidate) return
          this.diagnostic(turn, "cancel", "ttl_expired", id)
          this.cancelCandidate(id)
          turn.candidate = undefined
        }, Math.max(1, expiresAt - this.now()))}
        turn.candidate = candidate
      } catch (error) {
        // A failed idle wait must not immediately schedule itself again.
        if (anticipation) turn.attemptedAnticipationFingerprint = fingerprint
        if (hypothesis) {hypothesis.attempted = true;this.timers.clearTimeout(hypothesis.timer)}
        else if (candidates && source === "silence") turn.attemptedSilenceKey = silenceKey
        if (!flight.abort.signal.aborted) {
          // Fixed codes only; never put response bodies or credentials into diagnostics.
          const code = error instanceof RuntimeClientError ? error.code : ""
          const reason = ["runtime_preparation_cleanup_failed", "runtime_request_timeout", "runtime_network_error",
            "runtime_http_error", "invalid_runtime_preparation", "invalid_runtime_response"].includes(code)
            ? code : "preparation_failed"
          this.diagnostic(turn, "error", reason)
          this.report(error)
        }
      }
      finally {
        this.timers.clearTimeout(flight.timer)
        if (this.flight === flight) this.flight = undefined
        // Retry a changed real input after cleanup, never a failed unchanged input.
        if (this.turn && (this.turn !== turn || this.turn.anticipation || this.turn.hypothesis || this.silencePreparation)) this.maybePrepare(this.turn)
      }
    })()
    return candidates
  }

  private async confirm(turn: Turn<Result>, input: InputSnapshot): Promise<Result> {
    const signal = turn.confirmation!.signal
    try {
      const flight = this.flight
      if (flight?.turn === turn && !flight.hypothesis && flight.fingerprint === turn.fingerprint && !flight.abort.signal.aborted && this.finalWaitMs > 0) {
        let timer: unknown | undefined
        let aborted!: () => void
        const bounded = new Promise<void>((resolve, reject) => {
          timer = this.timers.setTimeout(resolve, this.finalWaitMs)
          aborted = () => reject(new Error("input_cancelled"))
          signal.addEventListener("abort", aborted, {once: true})
        })
        try {await Promise.race([flight.settled, bounded])}
        finally {this.timers.clearTimeout(timer);signal.removeEventListener("abort", aborted)}
      }
      if (signal.aborted || this.turn !== turn || turn.status !== "confirming") throw new Error("input_cancelled")
      let candidateId: string | null = null
      if (turn.candidate?.fingerprint === inputFingerprint(input) && turn.candidate.expiresAt > this.now()) {
        candidateId = turn.candidate.id
        this.timers.clearTimeout(turn.candidate.timer)
        turn.candidate = undefined
      }
      this.diagnostic(turn, "final", candidateId ? "candidate_used" : "ordinary_fallback", candidateId ?? undefined)
      this.invalidate(turn, false, "final_cleanup")
      // Never retry a failed/uncertain confirmation automatically; it may already have committed.
      const result = await this.options.transport.confirm(candidateId, input, signal)
      if (signal.aborted || this.turn !== turn) throw new Error("input_cancelled")
      turn.status = "confirmed"
      return result
    } catch (error) {
      this.invalidate(turn, false, "confirmation_failed")
      if (turn.status !== "cancelled") turn.status = "failed"
      throw error
    }
  }
}
