import {
  RuntimeClient,
  type RuntimeTimers,
  defaultRuntimeTimers,
  RuntimeClientError,
  InputOverlapCoordinator,
  inputFingerprint,
  RuntimeInputCandidateTransport,
  type ActivityAccepted,
  type ActivitySource,
  type ActivityView,
  type CapabilityReport,
  type ConversationMessage,
  type DelegatedExperience,
  type ExperienceConfig,
  type ExperienceProduct,
  type FetchTransport,
  type FormalOutput,
  type JsonObject,
  type RunView,
  type RuntimeSessionStream,
  type RuntimeSnapshot,
  type RuntimeSocket,
  type SocketContext,
  type SessionIdentity,
  type SocketFactory,
  type ToolApproval,
  type InputSnapshot,
  type RuntimeInputSubmission,
} from "../../../aios/packages/runtime-client/src/index"
import {focusExpired, SessionTurns, type SessionFocus, type UtteranceLock} from "./runtime-focus"
import {applyToolEvent, type ToolStep} from "./activity-tools"
import type {VoiceDiagnostic} from "./voice-diagnostics"
import {isAssistantSlug, isAssistantExperienceActivity} from "./assistant-experience"
import type {VisualPreparationScope, VisualPreparationSnapshot} from "./perception/visual-preparation"

export type VisualPreparationInput = {scope: VisualPreparationScope; type: "observe"; text: string} |
  {scope: VisualPreparationScope; type: "submitted" | "abandoned" | "finished"}

export type ConnectorCredentials = {baseUrl: string; token: string; deviceId: string; label: string}
export type ConnectorStatus = {device?: JsonObject; glasses?: JsonObject; runtime?: JsonObject}
export type WorkbenchState = {
  connection: "off" | "connecting" | "online" | "error"
  label: string
  baseUrl: string
  error: string | null
  busy: boolean
  capability: CapabilityReport | null
  connector: ConnectorStatus | null
  focus: SessionFocus
  sessions: SessionIdentity[]
  histories: Record<string, ConversationMessage[]>
  runs: Record<string, RunView[]>
  activities: Record<string, ActivityView | null>
  /** Per session: the task of the assistant's latest become_experience (its public tool.requested event). */
  assistantTasks: Record<string, string>
  /** Per session: its public tool events folded into steps (runtime words only, see activity-tools). */
  toolSteps: Record<string, ToolStep[]>
  approvals: Record<string, ToolApproval[]>
  outputs: Record<string, FormalOutput[]>
  experiences: ExperienceProduct[]
  experienceStatus: "idle" | "loading" | "ready" | "error"
  experienceContextVersion: number
  experienceError?: "sign_in_required" | "unavailable"
  delegation: DelegatedExperience[]
  mcpInputs: JsonObject[]
  pendingSessions: string[]
  voiceStatus: string | null
  /** Local preparation only; never a Runtime Activity or installed Experience. */
  visualPreparation?: VisualPreparationSnapshot
}
export type WorkbenchStorage = {load(): ConnectorCredentials | null; save(value: ConnectorCredentials | null): void}
export type ExperienceSourceFactory = (config: ExperienceConfig) => Promise<ActivitySource>
type TimingStage = "memory_preparation" | "route_select" | "route_adopt" | "input_prepare" | "focus_queue" | "session_create" | "input_stream" | "socket_factory" | "stream_ticket" | "stream_connect" | "submit_queue" | "run_submit" | "activity_submit" | "activity_snapshot" | "native_final" | "native_abandoned"
export type WorkbenchTiming = {
  preparationReason?: string
  preparationPhase?: string
  candidateId?: string
  stage: TimingStage
  phase: "started" | "completed" | "failed" | "received"
  timestamp: number
  generation: number
  traceId: string
  elapsedMs?: number
  nativeUtteranceId?: string
  nativeTimestamp?: number
  hasText?: boolean
  monotonicMs?: number
  clientMessageId?: string
  sessionId?: string
}
type InputTiming = {native?: NativeInputTiming; traceId: string; generation: number; startedAt: number; clientMessageId?: string; sessionId?: string}
type NativeInputTiming = {utteranceId?: string; timestamp?: number}
type RunObservation = {generation: number; runId?: string; early: Set<string>; hinted: boolean; wake?: () => void}
type HistoryRefresh = {generation: number; revision: number; promise: Promise<void>}
type ActivityRefreshHint = {activityId: string; sourceId?: string; policyVersion?: number; sourceGeneration?: number; sequence: number}
type ActivityRefresh = {generation: number; revision: number; hint: ActivityRefreshHint}
type ActivitySnapshotVersion = {sourceId: string; sourceGeneration?: number; policyId: string; policyVersion?: number}
type SubmittedVisualTurn = {scope: VisualPreparationScope; kind: "look" | "watch"; sourceId: string;
  sourceGeneration?: number; committedSequence?: number; idleHint: number; observedSequence: number; checking: boolean}
const configuredGatewayUrl = (process.env.EXPO_PUBLIC_AIOS_GATEWAY_URL ?? "").trim()
/** The public Gateway this build was made for (EXPO_PUBLIC_AIOS_GATEWAY_URL), or the local default. */
export const defaultGatewayUrl = /^https?:\/\/[^/]+\/?$/.test(configuredGatewayUrl)
  ? configuredGatewayUrl.replace(/\/$/, "")
  : "http://127.0.0.1:4316"
/** True when the build names a Gateway to connect to on its own. */
export const hasConfiguredGateway = defaultGatewayUrl === configuredGatewayUrl.replace(/\/$/, "") && !!configuredGatewayUrl
export type VoiceInputObservation = {text: string; revision: number; audioTimeMs: number; speaking: boolean; caughtUp: boolean; sourceAgeMs?: number; silenceMs?: number}
export type VoiceAnticipation = {sourceRevision: number; sourceAudioTimeMs: number; remainingLeaseMs: number}
/** A private ASR alternative for already captured audio; never a formal transcript. */
export type VoiceInputHypothesis = {hypothesisId: string; sourceRevision: number; sourceText: string;
  sourceAudioTimeMs: number; sourceAgeMs: number; text: string}
type Dependencies = {
  storage: WorkbenchStorage
  phoneAccountToken?: () => string | undefined
  /** How long a Gateway binding waits for the phone login to be restored on app start (default 15 s). */
  phoneAccountWaitMs?: number
  /** Gateway a signed-in phone may pair with by account alone; defaults to this build's public Gateway. */
  accountGatewayUrl?: string
  timers?: RuntimeTimers
  fetch?: FetchTransport
  socketFactory?: SocketFactory
  now?: () => number
  id?: () => string
  pollMs?: number
  requestTimeoutMs?: number
  monotonicNow?: () => number
  timing?: (event: WorkbenchTiming) => void
  /** Exact native utterance → accepted run association; observer cannot affect submission. */
  inputMessageBound?: (utteranceId: string, sessionId: string, messageId: string) => void
  frameRunBound?: (traceId: string, sessionId: string, runId: string) => void
  inputRunBound?: (utteranceId: string, sessionId: string, runId: string) => void
}
const active = (activity?: ActivityView | null) => !!activity && ["active", "starting"].includes(activity.status)
const terminal = (run: RunView) => ["completed", "cancelled", "failed"].includes(run.status)
const object = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
/** A non-2xx Gateway/Hub answer; the message is unchanged, the status lets callers tell 404 apart. */
export class GatewayHttpError extends Error {
  constructor(message: string, readonly status: number, readonly detail?: unknown) {super(message)}
}
/** Hub conversation routing (design 对话路由 §8). */
export type AddressingName = {name: string; aliases: string[]; owner: string; can_speak: boolean}
export type AddressingNames = {version: string; names: AddressingName[]}
export type WakeKind = "kola" | "name" | null
export type RoutedUtterance = {native?: NativeInputTiming; text: string; wake: WakeKind; wakeName?: string | null; pSelf?: number | null
  startedAtMs?: number | null; endedAtMs?: number | null}
export type AddressingRoute = {rule: number; kind: "experience" | "assistant" | "realtime" | "none"
  owner?: string | null; session_id?: string | null; activity_id?: string | null; name?: string | null}
export type AddressingResult = {route: AddressingRoute; announce: {earcon?: string | null; name?: string | null} | null; delivered: boolean}
type PendingAnnouncement = {sessionId: string | null; activityId: string | null; earcon: "assistant" | "experience"; name: string | null; expiresAt: number}
/** An announced handler is expected to start talking within this time; later outputs are not announced. */
export const ANNOUNCE_TTL_MS = 60_000
const ADDRESSING_TIMEOUT_MS = 8_000
const notFound = (error: unknown) => error instanceof GatewayHttpError && error.status === 404
/**
 * A Hub that cannot only choose (design 对话路由 §10): no endpoint (404/405), or a strict body
 * that rejects the `deliver` field (422 naming it). Other 422s are ordinary failures.
 */
const selectionUnsupported = (error: unknown) => error instanceof GatewayHttpError &&
  (error.status === 404 || error.status === 405 || (error.status === 422 && JSON.stringify(error.detail ?? "").includes("deliver")))
const parseRoute = (value: JsonObject): AddressingResult => {
  const rawRoute = object(value.route)
  const text = (key: string) => typeof rawRoute[key] === "string" && rawRoute[key] ? String(rawRoute[key]) : null
  const kinds = ["experience", "assistant", "realtime", "none"]
  const route: AddressingRoute = {rule: typeof rawRoute.rule === "number" ? rawRoute.rule : 7,
    kind: (kinds.includes(String(rawRoute.kind)) ? rawRoute.kind : "none") as AddressingRoute["kind"],
    owner: text("owner"), session_id: text("session_id"), activity_id: text("activity_id"), name: text("name")}
  const rawAnnounce = value.announce && typeof value.announce === "object" ? object(value.announce) : null
  const announce = rawAnnounce ? {earcon: typeof rawAnnounce.earcon === "string" ? rawAnnounce.earcon : null,
    name: typeof rawAnnounce.name === "string" && rawAnnounce.name.trim() ? rawAnnounce.name.trim() : null} : null
  return {route, announce, delivered: value.delivered === true}
}
export function workbenchError(error: unknown): string {
  if (error instanceof RuntimeClientError && error.outcomeUnknown)
    return "连接中断，操作结果尚未确认。请刷新状态后再操作。"
  return error instanceof Error ? error.message : "操作未完成，请重试。"
}
export class RuntimeWorkbenchController {
  private state: WorkbenchState = {
    connection: "off",
    label: "",
    baseUrl: defaultGatewayUrl,
    error: null,
    busy: false,
    capability: null,
    connector: null,
    focus: null,
    sessions: [],
    histories: {},
    runs: {},
    activities: {},
    assistantTasks: {},
    toolSteps: {},
    approvals: {},
    outputs: {},
    experiences: [],
    experienceStatus: "idle",
    experienceContextVersion: 0,
    delegation: [],
    mcpInputs: [],
    pendingSessions: [],
    voiceStatus: null,
  }
  private listeners = new Set<() => void>()
  private outputListeners = new Set<(output: FormalOutput) => void>()
  private userSubmissionListeners = new Set<() => void>()
  private visualInputListeners = new Set<(input: VisualPreparationInput) => void>()
  private activityListeners = new Set<(accepted: ActivityAccepted) => void>()
  private credentialListeners = new Set<(value: ConnectorCredentials | null) => void>()
  private credentials: ConnectorCredentials | null = null
  private phoneAccountRequired = false
  private suspended = false
  setSuspended(value: boolean) {
    this.suspended = value
    if (value) {this.shutdown(); this.update({connection: "off", voiceStatus: "AIOS 已暂停"})}
  }
  private requireRunning() {if (this.suspended) throw new Error("AIOS 已暂停，请先恢复 AIOS。")}
  private runtime: RuntimeClient | null = null
  private streams = new Map<string, RuntimeSessionStream>()
  private opening = new Map<string, Promise<RuntimeSessionStream>>()
  private cursors = new Map<string, number>()
  private runObservations = new Map<string, RunObservation>()
  private historyRefreshes = new Map<string, HistoryRefresh>()
  private activityRefreshes = new Map<string, ActivityRefresh>()
  private activitySnapshotVersions = new Map<string, ActivitySnapshotVersion>()
  private stoppedActivities = new Set<string>()
  private submittedVisualTurns = new Map<string, SubmittedVisualTurn>()
  private locks = new Map<string, UtteranceLock>()
  private streamLeases = new Map<string, number>()
  private turns = new SessionTurns()
  private focusQueue = new SessionTurns()
  private timer?: ReturnType<typeof setTimeout>
  private generation = 0
  private socketPreparations = new Set<() => void>()
  private openingSockets = new Map<string, {socket: RuntimeSocket; generation: number}>()
  private inputTimings = new WeakMap<UtteranceLock, InputTiming>()
  private nativeInputIds = new WeakMap<UtteranceLock, string>()
  private nativeInputsByMessage = new Map<string, {utteranceId: string; sessionId: string; generation: number}>()
  bindDiagnosticInput(messageId: string, sessionId: string, runId: string) {
    const input = this.nativeInputsByMessage.get(messageId)
    if (!input || input.generation !== this.generation || input.sessionId !== sessionId) return
    try {this.deps.inputRunBound?.(input.utteranceId, sessionId, runId)} catch { /* Diagnostic only. */ }
  }
  private timingSequence = 0
  private preparationEpoch = 0
  private preparationAbort?: AbortController
  private voicePreparation?: InputOverlapCoordinator<RuntimeInputSubmission>
  private voicePreparationFactory?: () => InputOverlapCoordinator<RuntimeInputSubmission>
  private voiceActivityPreparation = false
  private voiceSilencePreparation = false
  private preparedVoiceInput?: {lock: UtteranceLock; input: InputSnapshot; caughtUp: boolean}
  private refreshing?: Promise<void>
  private refreshingExperiences?: Promise<void>
  private experienceEpoch = 0
  private sourceFactory?: ExperienceSourceFactory
  private realtimeExperienceStarting?: {generation: number; contextVersion: number}
  /** null: not probed on this connection; false: the Hub has no routing (old path). */
  private addressingSupported: boolean | null = null
  private transcriptsRefused = false
  private voiceDiagnosticsRefused = false
  /** The Hub refused `deliver: false` on this connection: wake names off, the phone keeps the old path. */
  private selectionRefused = false
  private announcements: PendingAnnouncement[] = []
  private readonly now: () => number
  private readonly id: () => string
  private readonly monotonicNow: () => number
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now())
    this.id = deps.id ?? (() => `phone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`)
  }
  private newTiming(): InputTiming {
    return {traceId: `connection_${this.generation}_${++this.timingSequence}`, generation: this.generation, startedAt: this.monotonicNow()}
  }
  private timing(context: InputTiming, stage: TimingStage, phase: WorkbenchTiming["phase"], startedAt?: number, native?: NativeInputTiming, hasText?: boolean) {
    native ??= context.native
    // Never pass request bodies, URLs, credentials, titles or error messages to diagnostics.
    const event: WorkbenchTiming = {stage, phase, timestamp: this.now(), generation: context.generation, traceId: context.traceId,
      monotonicMs: this.monotonicNow(), clientMessageId: context.clientMessageId, sessionId: context.sessionId}
    if (startedAt !== undefined) event.elapsedMs = Math.max(0, Math.round(this.monotonicNow() - startedAt))
    if (native?.utteranceId && /^voice_\d+_\d+$/.test(native.utteranceId) && native.utteranceId.length < 64) event.nativeUtteranceId = native.utteranceId
    if (Number.isSafeInteger(native?.timestamp) && native!.timestamp! >= 0) event.nativeTimestamp = native!.timestamp
    if (typeof hasText === "boolean") event.hasText = hasText
    try {this.deps.timing?.(event)} catch { /* Diagnostics cannot prevent input. */ }
  }
  recordNativeInput(stage: "native_final" | "native_abandoned", native: NativeInputTiming, hasText: boolean) {
    this.timing(this.newTiming(), stage, "received", undefined, native, hasText)
  }
  /** Optional public Runtime capability, negotiated once per voice connection. */
  async configureVoicePreparation(enabled: boolean, options: {silencePreparation?: boolean; shadowHypotheses?: boolean} = {}): Promise<boolean> {
    this.preparationAbort?.abort()
    this.voicePreparation?.cancel()
    this.voicePreparation = undefined
    this.voicePreparationFactory = undefined
    this.voiceActivityPreparation = false
    this.voiceSilencePreparation = false
    this.preparedVoiceInput = undefined
    const epoch = ++this.preparationEpoch, generation = this.generation
    const credentials = this.credentials
    if (!enabled || !credentials) return false
    const abort = new AbortController()
    this.preparationAbort = abort
    const transport = new RuntimeInputCandidateTransport({baseUrl: credentials.baseUrl, token: credentials.token,
      fetch: this.deps.fetch, timers: this.deps.timers, timeoutMs: 1500, confirmTimeoutMs: this.deps.requestTimeoutMs ?? 30_000})
    try {
      const capabilities = await transport.loadCapabilities(abort.signal)
      if (abort.signal.aborted || epoch !== this.preparationEpoch || generation !== this.generation ||
          !capabilities.inputCandidates) return false
      this.voiceActivityPreparation = capabilities.activityCandidates === true && capabilities.chatCandidatesOnly === false
      const shadowHypotheses = options.shadowHypotheses === true && options.silencePreparation !== false
      this.voicePreparationFactory = () => new InputOverlapCoordinator({transport, capabilities, timers: this.deps.timers, now: this.monotonicNow,
        shadowHypotheses,
        ...(options.silencePreparation === false ? {} : {
          // Exact final validation still owns correctness. Shorter private
          // stability and a bounded retry reserve cover late ASR corrections.
          thresholds: {stablePartialMs: 40}, maxPreparationAttempts: shadowHypotheses ? 8 : 6,
          silencePreparation: {silenceMs: 200, reserveAttempts: shadowHypotheses ? 7 : 5},
        }),
        // A still-pending preparation must never add waiting to a final utterance.
        finalWaitMs: 0,
        diagnostic: event => {
          // Reuse bounded phone trace batching; no fetch or waiting in this callback.
          try {this.deps.timing?.({stage: "memory_preparation", phase: "received", timestamp: this.now(),
            monotonicMs: this.monotonicNow(), generation: this.generation, traceId: event.turnId,
            clientMessageId: event.turnId, sessionId: event.sessionId,
            preparationReason: event.reason, preparationPhase: event.phase, candidateId: event.candidateId})} catch {}
        }})
      this.voicePreparation = this.voicePreparationFactory()
      this.voiceSilencePreparation = options.silencePreparation !== false
      return true
    } catch {return false}
    finally {if (this.preparationAbort === abort) this.preparationAbort = undefined}
  }
  cancelVoicePreparation(lock?: UtteranceLock) {
    if (lock && this.preparedVoiceInput?.lock !== lock) return
    this.voicePreparation?.cancel()
    this.preparedVoiceInput = undefined
  }
  private currentVoiceScope(lock: UtteranceLock) {
    const activity = this.state.activities[lock.sessionId]
    return lock.activityId ? this.voiceActivityPreparation && active(activity) && activity?.activity_id === lock.activityId : !active(activity)
  }
  /** An accepted final owns its lifetime, independently of subsequent speech/focus. */
  private takeVoicePreparation(lock: UtteranceLock) {
    const prepared = this.preparedVoiceInput?.lock === lock ? this.preparedVoiceInput : undefined
    let coordinator = prepared && this.voicePreparation?.snapshot()?.status === "listening" ? this.voicePreparation : undefined
    // Pending speculation never adds a wait to final submission. Its eventual
    // receipt is cleaned up by the transport, while ordinary submission proceeds.
    if (coordinator && !coordinator.snapshot()?.candidateId) {coordinator.cancel("final_pending_no_wait"); coordinator = undefined}
    if (prepared) {
      this.preparedVoiceInput = undefined
      this.voicePreparation = this.voicePreparationFactory?.()
    }
    return {prepared, coordinator}
  }
  observeVoiceInput(lock: UtteranceLock, observation: VoiceInputObservation): boolean {
    const coordinator = this.voicePreparation
    if (!coordinator || this.locks.get(lock.id) !== lock || !this.currentVoiceScope(lock) ||
        this.state.focus?.sessionId !== lock.sessionId || typeof observation.text !== "string" ||
        !Number.isSafeInteger(observation.revision) || observation.revision < 0 ||
        !Number.isFinite(observation.audioTimeMs) || observation.audioTimeMs < 0 || observation.text.length > (lock.activityId ? 4000 : 16_000) ||
        typeof observation.speaking !== "boolean" || typeof observation.caughtUp !== "boolean" ||
        (observation.silenceMs !== undefined && (!Number.isSafeInteger(observation.silenceMs) ||
          observation.silenceMs < 0 || observation.silenceMs > observation.audioTimeMs ||
          (observation.speaking && observation.silenceMs !== 0)))) return false
    const previous = this.preparedVoiceInput
    if (previous?.lock === lock && (observation.audioTimeMs < previous.input.audioTimeMs ||
        observation.revision < previous.input.revision ||
        (observation.revision === previous.input.revision && observation.text.trim() !== previous.input.text))) return false
    const input: InputSnapshot = {scope: {sessionId: lock.sessionId, activityId: lock.activityId, generation: this.generation},
      turnId: lock.id, revision: observation.revision, audioTimeMs: observation.audioTimeMs,
      text: observation.text.trim(), imageRefs: []}
    if (previous?.lock !== lock) coordinator.begin(input.scope, lock.id)
    coordinator.partial(input)
    // Only native processed PCM proves a silence duration. An old bridge that
    // omits it cannot acquire an early-silence preparation window.
    coordinator.endpoint({...input, silenceMs: this.voiceSilencePreparation ? observation.silenceMs : undefined, probabilityComplete: null,
      speaking: observation.speaking, caughtUp: observation.caughtUp, sourceAgeMs: observation.sourceAgeMs})
    this.preparedVoiceInput = {lock, input, caughtUp: observation.caughtUp}
    return true
  }
  anticipateVoiceInput(lock: UtteranceLock, hint: VoiceAnticipation): boolean {
    const prepared = this.preparedVoiceInput
    if (!prepared || !prepared.caughtUp || prepared.lock !== lock || this.locks.get(lock.id) !== lock ||
        this.state.focus?.sessionId !== lock.sessionId || !this.currentVoiceScope(lock) ||
        !Number.isSafeInteger(hint.sourceRevision) || hint.sourceRevision < 0 ||
        hint.sourceRevision > prepared.input.revision || !Number.isFinite(hint.remainingLeaseMs) ||
        hint.remainingLeaseMs <= 0 || hint.remainingLeaseMs > 1500) return false
    return this.voicePreparation?.anticipation({...prepared.input, revision: hint.sourceRevision, audioTimeMs: hint.sourceAudioTimeMs,
      validUntilAudioTimeMs: hint.sourceAudioTimeMs + 1500,
      expiresAtMs: this.monotonicNow() + hint.remainingLeaseMs, caughtUp: true}) ?? false
  }
  offerVoiceHypothesis(lock: UtteranceLock, hint: VoiceInputHypothesis): boolean {
    const prepared = this.preparedVoiceInput
    if (!prepared || !prepared.caughtUp || prepared.lock !== lock || this.locks.get(lock.id) !== lock ||
        this.state.focus?.sessionId !== lock.sessionId || !this.currentVoiceScope(lock) ||
        typeof hint.hypothesisId !== "string" || !hint.hypothesisId || hint.hypothesisId.length > 128 ||
        !Number.isSafeInteger(hint.sourceRevision) || hint.sourceRevision !== prepared.input.revision ||
        typeof hint.sourceText !== "string" || hint.sourceText.trim() !== prepared.input.text ||
        typeof hint.text !== "string" || !hint.text.trim() || hint.text.length > (lock.activityId ? 4000 : 16_000) ||
        !Number.isSafeInteger(hint.sourceAudioTimeMs) || hint.sourceAudioTimeMs < 0 ||
        hint.sourceAudioTimeMs > prepared.input.audioTimeMs || prepared.input.audioTimeMs - hint.sourceAudioTimeMs > 200 ||
        !Number.isFinite(hint.sourceAgeMs) || hint.sourceAgeMs < 0 || hint.sourceAgeMs > 200) return false
    return this.voicePreparation?.offerHypothesis({scope: prepared.input.scope, turnId: lock.id,
      hypothesisId: hint.hypothesisId, sourceRevision: hint.sourceRevision,
      sourceFingerprint: inputFingerprint(prepared.input), sourceAudioTimeMs: hint.sourceAudioTimeMs,
      sourceAgeMs: hint.sourceAgeMs, text: hint.text.trim()}) ?? false
  }
  private async measured<T>(context: InputTiming, stage: TimingStage, operation: () => Promise<T>): Promise<T> {
    const startedAt = this.monotonicNow()
    this.timing(context, stage, "started")
    try {
      const result = await operation()
      this.timing(context, stage, "completed", startedAt)
      return result
    } catch (error) {
      this.timing(context, stage, "failed", startedAt)
      throw error
    }
  }
  private assertGeneration(generation: number) {
    if (generation !== this.generation) throw new Error("连接已关闭，输入未发送。")
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot = () => this.state
  subscribeOutputs = (fn: (output: FormalOutput) => void) => {
    this.outputListeners.add(fn)
    return () => this.outputListeners.delete(fn)
  }
  subscribeUserSubmissions = (fn: () => void) => {
    this.userSubmissionListeners.add(fn)
    return () => this.userSubmissionListeners.delete(fn)
  }
  subscribeVisualInputs = (fn: (input: VisualPreparationInput) => void) => {
    this.visualInputListeners.add(fn)
    return () => this.visualInputListeners.delete(fn)
  }
  private visualInput(lock: UtteranceLock, type: VisualPreparationInput["type"], text = "") {
    const generation = this.inputTimings.get(lock)?.generation ?? this.generation
    const scope = {lock, generation}
    if (type === "submitted") {
      const preparing = this.state.visualPreparation
      const activity = this.state.activities[lock.sessionId]
      if (preparing?.scope.lock === lock && preparing.scope.generation === generation &&
          activity?.activity_id === lock.activityId) {
        // A new visual final supersedes only the old local preview, never its Runtime request.
        for (const previous of this.submittedVisualTurns.values()) this.finishVisualTurn(previous)
        const version = this.activitySnapshotVersions.get(`${lock.sessionId}\0${lock.activityId}`)
        this.submittedVisualTurns.set(lock.id, {scope, kind: preparing.kind, sourceId: activity.source_id,
          sourceGeneration: version?.sourceGeneration, idleHint: 0, observedSequence: this.cursors.get(lock.sessionId) ?? 0, checking: false})
      }
    } else if (type === "abandoned" || type === "finished") {
      const submitted = this.submittedVisualTurns.get(lock.id)
      if (submitted?.scope.lock === lock && submitted.scope.generation === generation) this.submittedVisualTurns.delete(lock.id)
    }
    for (const fn of this.visualInputListeners) {
      try {fn(type === "observe" ? {scope, type, text} : {scope, type})} catch { /* Preparation cannot delay or reject speech. */ }
    }
  }
  private finishVisualTurn(turn: SubmittedVisualTurn) {
    if (this.submittedVisualTurns.get(turn.scope.lock.id) !== turn) return
    this.submittedVisualTurns.delete(turn.scope.lock.id)
    if (turn.scope.generation === this.generation) this.visualInput(turn.scope.lock, "finished")
  }
  private checkVisualTurnIdle(turn: SubmittedVisualTurn, sequence: number) {
    turn.idleHint = Math.max(turn.idleHint, sequence)
    if (turn.checking) return
    const current = () => turn.scope.generation === this.generation && this.submittedVisualTurns.get(turn.scope.lock.id) === turn
    turn.checking = true
    void Promise.resolve().then(async () => {
      while (current()) {
        const hint = turn.idleHint
        const observed = turn.observedSequence
        const activity = await this.client().activities.get(turn.scope.lock.activityId!)
        if (!current()) return
        if (hint !== turn.idleHint) continue
        // A newer model/tool/input event can race a read captured while idle.
        // Retain preparation and let the next hint/existing refresh query it again.
        if (observed !== turn.observedSequence) return
        const runtime = object(activity.runtime_state), inbox = object(activity.inbox), media = object(activity.media)
        const known = this.state.activities[turn.scope.lock.sessionId]
        const sourceVersion = this.activitySnapshotVersions.get(`${turn.scope.lock.sessionId}\0${turn.scope.lock.activityId}`)
        const ownIdentity = activity.activity_id === turn.scope.lock.activityId && activity.session_id === turn.scope.lock.sessionId &&
          known?.activity_id === activity.activity_id && known.source_id === turn.sourceId &&
          (!sourceVersion || sourceVersion.sourceId === turn.sourceId) &&
          activity.source_id === turn.sourceId && media.source_id === turn.sourceId &&
          Number.isSafeInteger(media.generation) && (media.generation as number) >= Math.max(turn.sourceGeneration ?? 0, sourceVersion?.sourceGeneration ?? 0) &&
          runtime.activity_id === activity.activity_id && Number.isSafeInteger(runtime.as_of_sequence) &&
          (runtime.as_of_sequence as number) >= Math.max(hint, observed)
        // A terminal hint alone says nothing about detached work, tools or queued input.
        // Only a fully current, authoritative idle state ends this local preview.
        if (ownIdentity && !(turn.kind === "watch" && isAssistantExperienceActivity(activity)) && activity.status === "active" &&
            activity.active_model_invocations === 0 && activity.tool_pending === 0 &&
            (inbox.pending ?? inbox.current) === 0 && (inbox.current === undefined || inbox.current === 0) && inbox.claimed === 0 &&
            runtime.phase === "waiting_for_input" && runtime.active_model_count === 0 &&
            runtime.pending_tool_count === 0 && runtime.inbox_pending_count === 0) this.finishVisualTurn(turn)
        return
      }
    }).catch(() => { /* A failed state read never means this request finished. */ }).finally(() => {turn.checking = false})
  }
  observeVisualInput(lock: UtteranceLock, text: string) {
    if (this.locks.get(lock.id) !== lock || this.state.focus?.sessionId !== lock.sessionId || text.length > 16_000) return
    const activity = this.state.activities[lock.sessionId]
    // The normal assistant route establishes its Activity before handing over a lock.
    // A raw chat or stale route keeps its original behavior without a guessed lifetime.
    if (!lock.activityId || !active(activity) || activity?.activity_id !== lock.activityId ||
        !isAssistantSlug(activity.experience_product_id?.replace(/^experience:/, ""))) return
    this.visualInput(lock, "observe", text)
  }
  isVisualPreparationCurrent(scope: VisualPreparationScope, submitted: boolean) {
    if (scope.generation !== this.generation || this.state.connection !== "online" || !this.credentials) return false
    if (!submitted && (this.locks.get(scope.lock.id) !== scope.lock || this.state.focus?.sessionId !== scope.lock.sessionId)) return false
    const activity = this.state.activities[scope.lock.sessionId]
    return !!scope.lock.activityId && active(activity) && activity?.activity_id === scope.lock.activityId &&
      isAssistantSlug(activity.experience_product_id?.replace(/^experience:/, ""))
  }
  /** The same owner/device-scoped state used by the existing realtime start guard. */
  hasRealtimeExperience(exceptPreparingSession?: string) {
    if (this.realtimeExperienceStarting?.generation === this.generation) return true
    return Object.values(this.state.activities).some(activity => {
      if (!activity || !["starting", "active", "stopping"].includes(activity.status)) return false
      if (activity.session_id === exceptPreparingSession && isAssistantExperienceActivity(activity)) return false
      return activity.experience_mode === "realtime" || isAssistantExperienceActivity(activity)
    })
  }
  setVisualPreparation(visualPreparation: VisualPreparationSnapshot) {
    const previous = this.state.visualPreparation
    if (visualPreparation !== previous) this.update({visualPreparation})
    // Formal media handoff, permission failure and scope replacement already
    // released the module's local demand; don't keep querying those retired scopes.
    for (const submitted of this.submittedVisualTurns.values())
      if (!visualPreparation || submitted.scope.lock !== visualPreparation.scope.lock ||
          submitted.scope.generation !== visualPreparation.scope.generation)
        this.submittedVisualTurns.delete(submitted.scope.lock.id)
  }
  subscribeActivityStarts = (fn: (accepted: ActivityAccepted) => void) => {
    this.activityListeners.add(fn)
    return () => this.activityListeners.delete(fn)
  }
  subscribeConnector = (fn: (value: ConnectorCredentials | null) => void) => {
    this.credentialListeners.add(fn)
    return () => this.credentialListeners.delete(fn)
  }
  getConnectorCredentials = () => this.credentials
  setExperienceSourceFactory(factory: ExperienceSourceFactory) {
    this.sourceFactory = factory
  }
  setVoiceStatus(voiceStatus: string | null) {
    this.update({voiceStatus})
  }
  reportError(error: unknown) {
    this.update({error: workbenchError(error)})
  }
  clearError() {
    this.update({error: null})
  }
  private get timers(): RuntimeTimers {return this.deps.timers ?? defaultRuntimeTimers}
  private update(value: Partial<WorkbenchState>) {
    // Includes automatic realtime-Activity focus changes, not only phone navigation.
    if ("focus" in value && value.focus?.sessionId !== this.state.focus?.sessionId) this.cancelVoicePreparation()
    this.state = {...this.state, ...value}
    for (const fn of this.listeners) fn()
  }
  client(): RuntimeClient {
    if (!this.runtime) throw new Error("请先连接 AIOS。")
    return this.runtime
  }
  async gateway<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", signal?: AbortSignal): Promise<T> {
    if (!this.credentials) throw new Error("请先连接 AIOS。")
    try {
      return await this.request<T>(this.credentials.baseUrl, path, body, this.credentials.token, method, signal)
    } catch (error) {
      // The Gateway forgot this phone's login (restart, expiry): bind again once and retry.
      if (!(error instanceof Error) || error.message !== "phone_account_binding_required" || !this.phoneAccountRequired || !this.credentials) throw error
      await this.bindPhoneAccount(this.credentials)
      return this.request<T>(this.credentials.baseUrl, path, body, this.credentials.token, method, signal)
    }
  }
  /** The Gateway's account binding belongs to another login or a pre-multi-user pairing: forget it. */
  private forgetPairing(reason: string) {
    this.deps.storage.save(null)
    this.credentials = null
    this.closeStreams()
    this.runtime = null
    this.update({connection: "error", error: reason})
  }
  /** Refresh the Gateway's in-memory phone proof after the account token rotates. */
  async phoneAccountChanged() {
    if (this.suspended) return
    if (!this.phoneAccountRequired || !this.credentials) return
    await this.bindPhoneAccount(this.credentials)
  }
  private async bindPhoneAccount(value: ConnectorCredentials) {
    // On app start the Gateway connection can run before the phone login has been restored;
    // wait briefly for the account token instead of failing the binding for the whole session.
    let token = this.deps.phoneAccountToken?.()
    for (let waited = 0, limit = this.deps.phoneAccountWaitMs ?? 15_000; !token && waited < limit; waited += 250) {
      await new Promise<void>(resolve => this.timers.setTimeout(resolve, 250))
      token = this.deps.phoneAccountToken?.()
    }
    if (!token) throw new Error("请先登录 AIOS 手机账号，再连接眼镜服务。")
    try {
      await this.request(value.baseUrl, "/v1/connector/phone-account/bind", {token}, value.token)
    } catch (error) {
      const code = error instanceof Error ? error.message : ""
      if (code === "device_account_changed_repair_required" || code === "fresh_pairing_required") {
        this.forgetPairing("这副眼镜的服务绑定属于另一个账号，请重新用配对码连接。")
        throw new Error("眼镜服务需要重新配对。")
      }
      throw error
    }
  }
  private async request<T>(
    baseUrl: string,
    path: string,
    body?: unknown,
    token?: string,
    method = body === undefined ? "GET" : "POST",
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await (this.deps.fetch ?? fetch)(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : {"Content-Type": "application/json"}),
        ...(token ? {Authorization: `Bearer ${token}`} : {}),
      },
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      ...(signal ? {signal} : {}),
    })
    const raw = await response.text()
    let data: unknown
    try {
      data = raw ? JSON.parse(raw) : null
    } catch {
      throw new Error("AIOS 返回了无法读取的响应。")
    }
    if (!response.ok) {
      const detail = object(data).detail ?? object(data).error
      throw new GatewayHttpError(
        typeof detail === "string"
          ? detail
          : typeof object(detail).message === "string"
          ? String(object(detail).message)
          : `无法连接 AIOS（${response.status}）。`,
        response.status,
        detail,
      )
    }
    return data as T
  }
  async restore() {
    if (this.suspended) return
    if (this.runtime) return
    try {
      const saved = this.deps.storage.load()
      if (saved) {
        try {
          await this.connect(saved)
        } catch (error) {
          // A pairing revoked on the Gateway (logout elsewhere, account switch) is replaced
          // from the signed-in account instead of asking for a code.
          const code = error instanceof Error ? error.message : ""
          const stale = ["device_credential_revoked", "device_authentication_required", "fresh_pairing_required", "眼镜服务需要重新配对。"].includes(code)
          if (!stale || !this.deps.phoneAccountToken?.() || saved.baseUrl !== this.accountGatewayUrl) throw error
          this.forgetPairing("")
          await this.pairWithAccount()
        }
      } else if (this.accountGatewayUrl && this.deps.phoneAccountToken?.()) await this.pairWithAccount()
    } catch (error) {
      this.update({connection: "error", error: workbenchError(error)})
    }
  }
  /** A signed-in phone connects to this build's Gateway with its account alone; no pairing code. */
  private get accountGatewayUrl() {
    return "accountGatewayUrl" in this.deps ? this.deps.accountGatewayUrl : hasConfiguredGateway ? defaultGatewayUrl : undefined
  }
  private async pairWithAccount() {
    this.requireRunning()
    const token = this.deps.phoneAccountToken?.()
    const baseUrl = this.accountGatewayUrl
    if (!token || !baseUrl || this.credentials) return
    this.update({connection: "connecting", error: null})
    const paired = await this.request<{device: {id: string; label: string}; token: string}>(
      baseUrl, "/v1/connector/phone-account/pair", {token, label: "我的手机"},
    )
    if (!paired.token || !paired.device?.id) throw new Error("AIOS 未返回有效的配对信息。")
    const value = {baseUrl, token: paired.token, deviceId: paired.device.id, label: paired.device.label}
    this.deps.storage.save(value)
    await this.connect(value)
  }
  async pair(baseUrl: string, code: string, label: string) {
    this.requireRunning()
    const parsed = new URL(baseUrl.trim())
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    )
      throw new Error("请填写完整的 AIOS 地址，例如 http://192.168.1.10:4316。")
    if (!code.trim() || !label.trim()) throw new Error("请填写配对码和手机名称。")
    if (this.credentials) throw new Error("请先断开当前 AIOS 连接。")
    this.update({connection: "connecting", error: null})
    try {
      const origin = parsed.origin
      const paired = await this.request<{device: {id: string; label: string}; token: string}>(
        origin,
        "/v1/connector/pair",
        {code: code.trim(), label: label.trim()},
      )
      if (!paired.token || !paired.device?.id) throw new Error("AIOS 未返回有效的配对信息。")
      const value = {baseUrl: origin, token: paired.token, deviceId: paired.device.id, label: paired.device.label}
      this.deps.storage.save(value)
      await this.connect(value)
    } catch (error) {
      this.update({connection: "error", error: workbenchError(error)})
      throw error
    }
  }
  async reconnect() {
    const saved = this.credentials ?? this.deps.storage.load()
    if (!saved) throw new Error("请先使用配对码连接 AIOS。")
    await this.connect(saved)
  }
  private async connect(value: ConnectorCredentials) {
    this.requireRunning()
    this.closeStreams()
    this.credentials = value
    this.phoneAccountRequired = false
    const generation = this.generation
    this.runtime = new RuntimeClient({
      baseUrl: value.baseUrl,
      token: value.token,
      fetch: this.deps.fetch, timers: this.deps.timers,
      requestTimeoutMs: this.deps.requestTimeoutMs,
      socketFactory: (context) => this.prepareSocket(context, value, generation),
    })
    this.update({connection: "connecting", baseUrl: value.baseUrl, label: value.label, error: null})
    for (const fn of this.credentialListeners) fn(value)
    try {
      const gatewayHealth = await this.request<{phone_account_required?: boolean}>(value.baseUrl, "/health")
      this.phoneAccountRequired = gatewayHealth.phone_account_required === true
      if (this.phoneAccountRequired) await this.bindPhoneAccount(value)
      // Marketplace loading is independent of the live conversation/approval path.
      void this.refreshExperiences().catch(() => undefined)
      await this.refresh()
      if (generation === this.generation) this.update({connection: "online"})
    } catch (error) {
      if (generation !== this.generation) return
      this.update({connection: "error", error: workbenchError(error)})
      throw error
    } finally {
      if (generation === this.generation) this.schedule()
    }
  }
  private guardianSocketFactories = new Map<string, () => RuntimeSocket>()
  private prepareSocket(context: SocketContext, credentials: ConnectorCredentials, generation: number): Promise<RuntimeSocket> {
    // RuntimeClient's open timer starts after the factory returns. Bound the
    // Gateway ticket/factory separately, including transports that ignore abort.
    const timing = {...this.newTiming(), generation}
    const abort = new AbortController()
    return this.measured(timing, "socket_factory", () => new Promise<RuntimeSocket>((resolve, reject) => {
      let settled = false
      const cleanup = () => {this.timers.clearTimeout(timer); this.socketPreparations.delete(cancel)}
      const fail = (error: unknown) => {
        if (settled) return
        settled = true; cleanup(); abort.abort(); reject(error)
      }
      const cancel = () => fail(new Error("连接已关闭，输入未发送。"))
      const timer = this.timers.setTimeout(() => fail(new RuntimeClientError("REQUEST_TIMEOUT", "AIOS 建立会话连接超时，请检查连接后重试。")), this.deps.requestTimeoutMs ?? 30_000)
      this.socketPreparations.add(cancel)
      void Promise.resolve().then(async () => {
        this.assertGeneration(generation)
        const guardianFactory = this.guardianSocketFactories.get(context.sessionId)
        if (guardianFactory) return guardianFactory()
        if (this.deps.socketFactory) return this.deps.socketFactory(context)
        const ticket = await this.measured(timing, "stream_ticket", () => this.request<{ticket: string}>(
          credentials.baseUrl, "/v1/connector/stream-tickets", {kind: "runtime", sessionId: context.sessionId}, credentials.token, "POST", abort.signal,
        ))
        this.assertGeneration(generation)
        if (abort.signal.aborted) throw new Error("会话连接已取消。")
        return new WebSocket(`${context.url}?ticket=${encodeURIComponent(ticket.ticket)}`)
      }).then(socket => {
        if (settled || generation !== this.generation) {
          try {socket.close()} catch {}
          cancel()
          return
        }
        // Own the raw socket until RuntimeClient finishes open + resume and
        // hands back a RuntimeSessionStream. Disconnect also closes this gap.
        this.openingSockets.set(context.sessionId, {socket, generation})
        settled = true; cleanup(); resolve(socket)
      }, fail)
    }))
  }
  private schedule() {
    if (this.timer) clearTimeout(this.timer)
    if (!this.runtime) return
    this.timer = setTimeout(() => {
      void this.refresh()
        .catch((error) => this.update({connection: "error", error: workbenchError(error)}))
        .finally(() => this.schedule())
    }, this.deps.pollMs ?? 5000)
  }
  private closeStreams() {
    void this.configureVoicePreparation(false)
    this.generation++
    this.setVisualPreparation(null)
    this.addressingSupported = null
    this.selectionRefused = false
    this.announcements = []
    for (const observation of this.runObservations.values()) observation.wake?.()
    this.runObservations.clear()
    this.historyRefreshes.clear()
    this.activityRefreshes.clear()
    this.activitySnapshotVersions.clear()
    this.stoppedActivities.clear()
    this.submittedVisualTurns.clear()
    for (const cancel of this.socketPreparations) cancel()
    for (const {socket} of this.openingSockets.values()) {
      try {socket.close()} catch {}
    }
    this.openingSockets.clear()
    this.guardianSocketFactories.clear()
    // Old queued input retains its generation guard; a new connection must not
    // wait for an obsolete session POST or socket handshake to finish.
    this.focusQueue = new SessionTurns()
    this.refreshing = undefined
    this.invalidateExperiences()
    if (this.timer) clearTimeout(this.timer)
    for (const stream of this.streams.values()) {
      this.cursors.set(stream.sessionId, stream.afterSequence)
      stream.close()
    }
    this.streams.clear()
    this.opening.clear()
    this.locks.clear()
    this.streamLeases.clear()
  }
  shutdown() {
    this.closeStreams()
    this.phoneAccountRequired = false
    this.runtime = null
    for (const fn of this.credentialListeners) fn(null)
  }
  async disconnect() {
    // Stop phone transport before revocation; local D20 services remain independently owned.
    const saved = this.credentials
    this.closeStreams()
    this.phoneAccountRequired = false
    this.runtime = null
    for (const fn of this.credentialListeners) fn(null)
    this.update({connection: "off", voiceStatus: null})
    // A failed revocation must never make the phone reconnect automatically on restart.
    this.deps.storage.save(null)
    if (saved) {
      try {
        await this.request(saved.baseUrl, "/v1/connector/disconnect", {}, saved.token)
      } catch (error) {
        this.update({error: "手机已停止连接，但服务端撤销尚未确认，请重试断开。"})
        throw error
      }
    }
    this.credentials = null
    this.deps.storage.save(null)
    this.update({
      label: "",
      connector: null,
      focus: null,
      sessions: [],
      histories: {},
      runs: {},
      activities: {},
      assistantTasks: {},
      toolSteps: {},
      approvals: {},
      outputs: {},
      experiences: [],
      delegation: [],
      mcpInputs: [],
      error: null,
    })
  }
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    const generation = this.generation
    const promise = this.load(generation)
    this.refreshing = promise
    void promise
      .finally(() => {
        if (this.refreshing === promise) this.refreshing = undefined
      })
      .catch(() => undefined)
    return promise
  }
  invalidateExperiences() {
    this.experienceEpoch++
    this.refreshingExperiences = undefined
    this.update({experiences: [], delegation: [], experienceStatus: "idle", experienceError: undefined,
      experienceContextVersion: this.state.experienceContextVersion + 1})
  }
  refreshExperiences(options: {force?: boolean} = {}): Promise<void> {
    if (this.refreshingExperiences && !options.force) return this.refreshingExperiences
    const client = this.client()
    const generation = this.generation
    const epoch = ++this.experienceEpoch
    this.update({experienceStatus: "loading", experienceError: undefined})
    const current = () => generation === this.generation && epoch === this.experienceEpoch
    const promise = (async () => {
      try {
        const experiences = await client.experiences.installed()
        if (!current()) return
        const capability = await client.capabilities()
        if (!current()) return
        const delegation = capability.mode === "supported" && capability.capabilities.extensions.experience_delegation
          ? (await client.experiences.delegation()).experiences : []
        if (current()) this.update({experiences, delegation, experienceStatus: "ready", experienceError: undefined})
      } catch (error) {
        if (!current()) return
        this.update({experiences: [], delegation: [], experienceStatus: "error",
          experienceError: error instanceof RuntimeClientError && error.status === 401 ? "sign_in_required" : "unavailable"})
        throw error
      }
    })()
    this.refreshingExperiences = promise
    void promise.finally(() => {
      if (this.refreshingExperiences === promise) this.refreshingExperiences = undefined
    }).catch(() => undefined)
    return promise
  }
  private async load(generation: number) {
    const client = this.client()
    const [sessions, capability, connector, mcpInputs] = await Promise.all([
      client.sessions.list(),
      client.capabilities(),
      this.gateway<ConnectorStatus>("/v1/connector/status"),
      client.approvals.mcpInputs(),
    ])
    if (generation !== this.generation) return
    this.update({sessions, capability, connector, mcpInputs, connection: "online"})
    // Discover tasks through public HTTP state. Idle historical sessions need no WebSocket.
    for (let offset = 0; offset < sessions.length; offset += 4) {
      await Promise.all(
        sessions
          .slice(offset, offset + 4)
          .filter((session) => session.status === "open")
          .map(async (session) => {
            const sessionId = session.session_id
            try {
              const [view, working] = await Promise.all([
                client.sessions.get(sessionId),
                client.sessions.workingState(sessionId),
              ])
              if (generation !== this.generation) return
              const hasActivity =
                !!working &&
                typeof working.activity_id === "string" &&
                working.terminal !== true &&
                !["stopped", "failed"].includes(String(working.runtime_phase))
              this.update({runs: {...this.state.runs, [sessionId]: view.runs}})
              if (hasActivity || this.needsStream(sessionId) || this.streams.has(sessionId)) {
                await this.withStream(sessionId, async (stream) => {
                  const snapshot = await stream.snapshot()
                  if (generation !== this.generation) return
                  this.acceptSnapshot(sessionId, snapshot)
                  if (this.state.focus?.sessionId === sessionId) await this.loadHistory(sessionId)
                })
              } else if (this.state.activities[sessionId] || this.state.approvals[sessionId]?.length) {
                this.update({
                  activities: {...this.state.activities, [sessionId]: null},
                  approvals: {...this.state.approvals, [sessionId]: []},
                })
              }
            } catch (error) {
              if (generation === this.generation) this.reportError(error)
            }
          }),
      )
      if (generation !== this.generation) return
    }
    // A dropped final hint/read must not strand a local watch forever. Reuse the
    // existing refresh cycle to recheck authority, without any elapsed-time expiry.
    for (const turn of this.submittedVisualTurns.values())
      if (turn.committedSequence !== undefined && turn.idleHint >= turn.committedSequence)
        this.checkVisualTurnIdle(turn, turn.idleHint)
    this.releaseIdleStreams()
  }
  private needsStream(sessionId: string): boolean {
    return (
      this.streamLeases.has(sessionId) ||
      this.state.focus?.sessionId === sessionId ||
      (!!this.state.activities[sessionId] &&
        ["starting", "active", "stopping"].includes(this.state.activities[sessionId]!.status)) ||
      (this.state.runs[sessionId] ?? []).some((run) => !terminal(run)) ||
      this.state.pendingSessions.includes(sessionId) ||
      [...this.locks.values()].some((lock) => lock.sessionId === sessionId)
    )
  }
  private releaseIdleStreams() {
    for (const [sessionId, stream] of this.streams) {
      if (this.needsStream(sessionId)) continue
      this.cursors.set(sessionId, stream.afterSequence)
      stream.close()
      this.streams.delete(sessionId)
    }
  }
  private async withStream<T>(sessionId: string, operation: (stream: RuntimeSessionStream) => Promise<T>): Promise<T> {
    const generation = this.generation
    // A terminal snapshot may precede the command's final acknowledgement. Keep
    // every overlapping operation alive until its own exchange has settled.
    this.streamLeases.set(sessionId, (this.streamLeases.get(sessionId) ?? 0) + 1)
    try {
      return await operation(await this.streamFor(sessionId))
    } finally {
      if (generation === this.generation) {
        const remaining = (this.streamLeases.get(sessionId) ?? 1) - 1
        if (remaining) this.streamLeases.set(sessionId, remaining)
        else this.streamLeases.delete(sessionId)
        this.releaseIdleStreams()
      }
    }
  }
  private acceptSnapshot(sessionId: string, snapshot: Pick<RuntimeSnapshot, "activity" | "source" | "approvals">) {
    const activity = snapshot.activity, source = snapshot.source
    if (activity) {
      // A stream reply is authoritative only for its own session and media identity.
      if (activity.session_id !== sessionId || (active(activity) && !source) || (source && (source.source_id !== activity.source_id ||
          !Number.isSafeInteger(source.generation) || source.generation < 0))) return
      const key = `${sessionId}\0${activity.activity_id}`
      if (active(activity) && this.stoppedActivities.has(key)) return
      const previousVersion = this.activitySnapshotVersions.get(key)
      const policyVersion = Number.isSafeInteger(activity.policy.version) ? activity.policy.version : undefined
      if (previousVersion && (previousVersion.sourceId !== activity.source_id ||
          (source && previousVersion.sourceGeneration !== undefined && source.generation < previousVersion.sourceGeneration) ||
          (previousVersion.policyId === activity.policy.policy_id && previousVersion.policyVersion !== undefined &&
            (policyVersion === undefined || policyVersion < previousVersion.policyVersion)))) return
      const hint = this.activityRefreshes.get(sessionId)?.hint
      if (active(activity) && hint && (hint.activityId !== activity.activity_id ||
          (hint.sourceId && (!source || hint.sourceId !== source.source_id)) ||
          (hint.sourceGeneration !== undefined && (!source || source.generation < hint.sourceGeneration)) ||
          (hint.policyVersion !== undefined && (policyVersion === undefined || policyVersion < hint.policyVersion)))) return
      if (["stopped", "failed"].includes(activity.status)) this.stoppedActivities.add(key)
      this.activitySnapshotVersions.set(key, {sourceId: activity.source_id, sourceGeneration: source?.generation,
        policyId: activity.policy.policy_id, policyVersion})
    } else if (this.activityRefreshes.has(sessionId)) {
      // An older empty reply can race the public start/reconfiguration hint.
      // Let the event-triggered read confirm that absence before clearing a card.
      return
    }
    if (this.preparedVoiceInput?.input.scope.sessionId === sessionId) {
      const expectedActivity = this.preparedVoiceInput.input.scope.activityId
      const currentActivity = active(snapshot.activity) ? snapshot.activity?.activity_id ?? null : null
      if (expectedActivity !== currentActivity) this.cancelVoicePreparation()
    }
    const previous = this.state.activities[sessionId]
    this.update({
      activities: {...this.state.activities, [sessionId]: snapshot.activity},
      approvals: {...this.state.approvals, [sessionId]: snapshot.approvals},
    })
    if (
      snapshot.activity &&
      snapshot.source &&
      active(snapshot.activity) &&
      snapshot.activity.activity_id !== previous?.activity_id
    ) {
      if (snapshot.activity.experience_mode === "realtime") this.update({focus: {sessionId, touchedAt: this.now()}})
      for (const fn of this.activityListeners)
        fn({type: "agent.activity.accepted", activity: snapshot.activity, source: snapshot.source})
    }
  }
  private refreshActivityInBackground(sessionId: string, hint: ActivityRefreshHint) {
    const generation = this.generation
    const existing = this.activityRefreshes.get(sessionId)
    if (existing?.generation === generation) {
      if (hint.sequence <= existing.hint.sequence) return
      existing.hint = hint
      existing.revision++
      return
    }
    const refresh: ActivityRefresh = {generation, revision: 1, hint}
    this.activityRefreshes.set(sessionId, refresh)
    const current = () => generation === this.generation && this.activityRefreshes.get(sessionId) === refresh
    const release = () => {if (this.activityRefreshes.get(sessionId) === refresh) this.activityRefreshes.delete(sessionId)}
    void Promise.resolve().then(async () => {
      try {
        do {
          const revision = refresh.revision
          await this.withStream(sessionId, async stream => {
            const snapshot = await stream.snapshot()
            if (!current() || revision !== refresh.revision) return
            // The onMessage path validated this same snapshot against the latest
            // hint. A confirmed empty state is meaningful only after this read.
            if (!snapshot.activity) {
              release()
              this.acceptSnapshot(sessionId, snapshot)
            } else this.acceptSnapshot(sessionId, snapshot)
          })
          if (!current() || revision === refresh.revision) return
        } while (current())
      } finally {release()}
    }).catch(error => {if (generation === this.generation) this.reportError(error)})
  }
  async streamFor(sessionId: string, guardianSocketFactory?: () => RuntimeSocket): Promise<RuntimeSessionStream> {
    const existing = this.streams.get(sessionId)
    if (existing && !existing.isClosed) return existing
    const opening = this.opening.get(sessionId)
    if (opening) return opening
    // Only the authorized camera watcher supplies this optional transport. Every
    // caller still shares the same stream/cursor/output parser for this session.
    if (guardianSocketFactory) this.guardianSocketFactories.set(sessionId, guardianSocketFactory)
    const generation = this.generation
    const timing = this.newTiming()
    this.timing(timing, "stream_connect", "started")
    let connected: RuntimeSessionStream | undefined
    let retired = false
    const pending = this.client()
      .connect(sessionId, {
        afterSequence: this.cursors.get(sessionId) ?? 0,
        onEvent: (event, {replayed}) => {
          if (generation === this.generation && !retired && !connected?.isClosed) {
            this.cursors.set(sessionId, event.sequence)
            // A current public terminal event is only a hint to query authority.
            // Replayed events and events for another run never release a turn.
            if (!replayed && event.visibility === "public" && event.session_id === sessionId && typeof event.run_id === "string" &&
                ["run.completed", "run.cancelled", "run.failed"].includes(event.event_type)) {
              const observation = this.runObservations.get(sessionId)
              if (observation?.generation === generation) {
                if (!observation.runId) {
                  // Completion can beat the submit HTTP response. Bound the hint
                  // buffer; overflow simply keeps the normal polling fallback.
                  if (observation.early.size < 16) observation.early.add(event.run_id)
                } else if (observation.runId === event.run_id) {
                  observation.hinted = true
                  observation.wake?.()
                }
              }
            }
            // The assistant took on a task (become_experience): its Experience page shows it.
            const payload = event.public_payload ?? {}
            if (!replayed && event.visibility === "public" && event.event_type === "diagnostic.input.trace" &&
                event.session_id === sessionId && typeof event.run_id === "string" && typeof payload.client_message_id === "string")
              this.bindDiagnosticInput(payload.client_message_id, sessionId, event.run_id)
            // A replayed causal trace is still authoritative diagnostic evidence.
            // Binding only recovers an existing native frame mark; it never executes
            // an output. Keep playback/activity replay gates independent below.
            if (event.visibility === "public" && event.event_type === "diagnostic.guardian.trace" &&
                event.session_id === sessionId && typeof event.run_id === "string" && Array.isArray(payload.trace_ids)) {
              for (const traceId of payload.trace_ids.slice(0, 64)) {
                if (typeof traceId === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(traceId)) {
                  try {this.deps.frameRunBound?.(traceId, sessionId, event.run_id)} catch { /* Diagnostic only. */ }
                }
              }
            }
            if (!replayed && event.visibility === "public" && event.session_id === sessionId) {
              const activityId = typeof payload.activity_id === "string" ? payload.activity_id : event.activity_id
              if (typeof activityId === "string" && (!event.activity_id || event.activity_id === activityId)) {
                for (const turn of this.submittedVisualTurns.values())
                  if (turn.scope.generation === generation && turn.scope.lock.sessionId === sessionId && turn.scope.lock.activityId === activityId)
                    turn.observedSequence = Math.max(turn.observedSequence, event.sequence)
                if (["inbox.item.committed", "inbox.item.cancelled", "inbox.item.superseded"].includes(event.event_type) &&
                    payload.kind === "user_message_ready" && typeof payload.ref_id === "string") {
                  const turn = this.submittedVisualTurns.get(payload.ref_id)
                  if (turn?.scope.generation === generation && turn.scope.lock.sessionId === sessionId && turn.scope.lock.activityId === activityId) {
                    if (event.event_type !== "inbox.item.committed") this.finishVisualTurn(turn)
                    else turn.committedSequence = Math.max(turn.committedSequence ?? 0, event.sequence)
                  }
                }
                if (["model.batch.completed", "invocation.audit.completed"].includes(event.event_type))
                  for (const turn of this.submittedVisualTurns.values())
                    if (turn.committedSequence !== undefined && event.sequence >= turn.committedSequence &&
                        turn.scope.generation === generation && turn.scope.lock.sessionId === sessionId && turn.scope.lock.activityId === activityId)
                      this.checkVisualTurnIdle(turn, event.sequence)
              }
            }
            if (!replayed && event.visibility === "public" && event.session_id === sessionId &&
                ["agent.activity.started", "source.reconfigured", "agent.activity.observation_changed"].includes(event.event_type)) {
              const activityId = typeof payload.activity_id === "string" ? payload.activity_id : event.activity_id
              const sourceId = typeof payload.source_id === "string" ? payload.source_id : undefined
              const policy = object(payload.policy)
              const known = this.state.activities[sessionId]
              if (typeof activityId === "string" && activityId && (!event.activity_id || event.activity_id === activityId) &&
                  !this.stoppedActivities.has(`${sessionId}\0${activityId}`) &&
                  (event.event_type === "agent.activity.started" || !known || known.activity_id === activityId) &&
                  (!known || known.activity_id !== activityId || !sourceId || known.source_id === sourceId))
                this.refreshActivityInBackground(sessionId, {activityId, sourceId, sequence: event.sequence,
                  policyVersion: Number.isSafeInteger(policy.version) ? policy.version as number : undefined,
                  sourceGeneration: Number.isSafeInteger(payload.generation) ? payload.generation as number : undefined})
            }
            const args = payload.arguments as JsonObject | undefined
            if (event.event_type === "tool.requested" && payload.tool_name === "become_experience" && typeof args?.task === "string" && args.task.trim())
              this.update({assistantTasks: {...this.state.assistantTasks, [sessionId]: args.task.trim().slice(0, 200)}})
            // What the Activity is doing now (its 正在发生 card and run page): tool events only.
            const steps = this.state.toolSteps[sessionId] ?? []
            const nextSteps = applyToolEvent(steps, event, this.now())
            if (nextSteps !== steps) this.update({toolSteps: {...this.state.toolSteps, [sessionId]: nextSteps}})
            // A stopped Activity is gone now, not at the next poll: its 正在发生 card and its media go at once.
            if (!replayed && event.visibility === "public" && event.session_id === sessionId &&
                ["agent.activity.stopped", "agent.activity.failed"].includes(event.event_type) &&
                typeof payload.activity_id === "string" && (!event.activity_id || event.activity_id === payload.activity_id)) {
              this.stoppedActivities.add(`${sessionId}\0${payload.activity_id}`)
              for (const turn of this.submittedVisualTurns.values())
                if (turn.scope.lock.sessionId === sessionId && turn.scope.lock.activityId === payload.activity_id) this.finishVisualTurn(turn)
              if (this.state.activities[sessionId]?.activity_id === payload.activity_id)
                this.update({activities: {...this.state.activities, [sessionId]: null}})
            }
            if (event.event_type === "session.permission_mode.changed" &&
                this.preparedVoiceInput?.input.scope.sessionId === sessionId) this.cancelVoicePreparation()
          }
        },
        onOutput: (output) => {
          if (generation === this.generation && !retired && !connected?.isClosed) this.acceptOutput(output)
        },
        onMessage: (message) => {
          if (generation !== this.generation || retired || connected?.isClosed) return
          if (message.type === "tool.approval.snapshot" && Array.isArray(message.requests))
            this.update({approvals: {...this.state.approvals, [sessionId]: message.requests as ToolApproval[]}})
          // A device-initiated stream can open after an HTTP refresh captured
          // its session list. Publish the initial authoritative Activity now,
          // so that refresh cannot close a live media stream as idle.
          if (message.type === "agent.activity.snapshot")
            this.acceptSnapshot(sessionId, {activity: message.activity as ActivityView | null,
              source: message.source as RuntimeSnapshot["source"], approvals: this.state.approvals[sessionId] ?? []})
        },
        onError: (error) => {
          if (generation === this.generation && !retired && !connected?.isClosed) this.reportError(error)
        },
        onClose: (event) => {
          if (!retired && generation === this.generation && this.preparedVoiceInput?.input.scope.sessionId === sessionId)
            this.cancelVoicePreparation()
          retired = true
          // A guardian carrier may fail after resume succeeded. Keep the same
          // cursor and reconnect once over the normal transport; intentional
          // closure or an account/permission rejection must not start a retry.
          if (guardianSocketFactory && connected && event.code !== 1000 && event.code !== 4401 && event.code !== 4403) {
            void Promise.resolve().then(() => {
              if (generation !== this.generation || this.streams.get(sessionId) !== connected) return
              return this.streamFor(sessionId)
            }).catch(error => {if (generation === this.generation) this.reportError(error)})
          }
        },
      })
      .then((stream) => {
        connected = stream
        if (generation !== this.generation) {
          stream.close()
          throw new Error("连接已关闭。")
        }
        this.streams.set(sessionId, stream)
        this.timing(timing, "stream_connect", "completed", timing.startedAt)
        return stream
      })
      .catch(error => {this.timing(timing, "stream_connect", "failed", timing.startedAt); throw error})
      .finally(() => {
        if (this.guardianSocketFactories.get(sessionId) === guardianSocketFactory)
          this.guardianSocketFactories.delete(sessionId)
        const raw = this.openingSockets.get(sessionId)
        if (raw?.generation === generation) {
          this.openingSockets.delete(sessionId)
          if (!connected) {try {raw.socket.close()} catch {}}
        }
        if (this.opening.get(sessionId) === pending) this.opening.delete(sessionId)
      })
    this.opening.set(sessionId, pending)
    return pending
  }
  private acceptOutput(output: FormalOutput) {
    const previous = this.state.outputs[output.session_id] ?? []
    const index = previous.findIndex((item) => item.output_id === output.output_id)
    const combined =
      output.phase === "delta" && index >= 0 ? {...output, text: previous[index].text + output.text} : output
    this.update({
      outputs: {
        ...this.state.outputs,
        [output.session_id]: [...previous.filter((item) => item.output_id !== output.output_id), combined].slice(-200),
      },
    })
    // Output never changes focus or its idle clock; replay is passed on explicitly for the audio queue.
    for (const fn of this.outputListeners) fn(output)
    if (["completed", "cancelled", "failed"].includes(output.phase))
      this.refreshHistoryInBackground(output.session_id)
  }
  async loadHistory(sessionId: string): Promise<void> {
    const generation = this.generation
    const existing = this.historyRefreshes.get(sessionId)
    if (existing?.generation === generation) {
      existing.revision++
      return existing.promise
    }
    const client = this.client()
    const refresh: HistoryRefresh = {generation, revision: 1, promise: Promise.resolve()}
    this.historyRefreshes.set(sessionId, refresh)
    const release = () => {
      if (this.historyRefreshes.get(sessionId) === refresh) this.historyRefreshes.delete(sessionId)
    }
    refresh.promise = Promise.resolve().then(async () => {
      try {
        do {
          const revision = refresh.revision
          try {
            const history = await client.sessions.history(sessionId)
            if (generation !== this.generation || this.historyRefreshes.get(sessionId) !== refresh) return
            // A newer input/output requested history while this read was in flight.
            // Read once more before publishing, rather than showing a stale result.
            if (revision === refresh.revision) {
              this.update({histories: {...this.state.histories, [sessionId]: history}})
              if (generation !== this.generation || this.historyRefreshes.get(sessionId) !== refresh || revision === refresh.revision) return
            }
          } catch (error) {
            if (generation !== this.generation || this.historyRefreshes.get(sessionId) !== refresh) return
            if (revision === refresh.revision) throw error
          }
        } while (generation === this.generation)
      } finally {
        // Release before this async body settles: a queued microtask must start
        // a new read, rather than attach to a drain that can no longer run it.
        release()
      }
    }).finally(release)
    return refresh.promise
  }
  private refreshHistoryInBackground(sessionId: string) {
    const generation = this.generation
    void this.loadHistory(sessionId).catch(error => {if (generation === this.generation) this.reportError(error)})
  }
  private waitForRunObservation(observation: RunObservation, pollAt: number, acceptHint: boolean): Promise<void> {
    if ((acceptHint && observation.hinted) || observation.generation !== this.generation) return Promise.resolve()
    return new Promise(resolve => {
      const wake = () => {this.timers.clearTimeout(timer); if (observation.wake === hinted) observation.wake = undefined; resolve()}
      const hinted = () => {if (acceptHint || observation.generation !== this.generation) wake()}
      const timer = this.timers.setTimeout(wake, Math.max(0, pollAt - this.monotonicNow()))
      observation.wake = hinted
    })
  }
  async selectSession(sessionId: string) {
    this.cancelVoicePreparation()
    this.update({focus: {sessionId, touchedAt: this.now()}})
    await Promise.all([
      this.loadHistory(sessionId),
      this.withStream(sessionId, async (stream) => this.acceptSnapshot(sessionId, await stream.snapshot())),
    ])
    this.releaseIdleStreams()
  }
  async createChat() {
    this.cancelVoicePreparation()
    const generation = this.generation
    const session = await this.client().sessions.create({title: "新对话"})
    this.assertGeneration(generation)
    this.update({
      sessions: [session, ...this.state.sessions],
      focus: {sessionId: session.session_id, touchedAt: this.now()},
    })
    await this.streamFor(session.session_id)
    this.assertGeneration(generation)
    this.releaseIdleStreams()
    return session
  }
  /** True once the Hub answered the names list; false after it said 404 (fall back to focus delivery). */
  addressingAvailable(): boolean | null {return this.addressingSupported}
  /** GET the wake names. Null when the Hub has no routing yet (404) — the phone then keeps the old path. */
  /** H5 observations use the existing transport, without adding a transcript or starting a run. */
  submitVoiceDiagnostic(diagnostic: VoiceDiagnostic): void {
    if (this.voiceDiagnosticsRefused || !this.getConnectorCredentials()) return
    const abort = new AbortController()
    const timer = this.timers.setTimeout(() => abort.abort(), 3_000)
    try {
      void this.gateway<unknown>("/api/v1/phone/transcripts", {diagnostics_only: true, voice_diagnostics: diagnostic}, "POST", abort.signal)
        .catch(error => {
          if (error instanceof GatewayHttpError && [404, 405, 422].includes(error.status)) this.voiceDiagnosticsRefused = true
        }).finally(() => this.timers.clearTimeout(timer))
    } catch {this.timers.clearTimeout(timer)} // Diagnostic transport failures must not affect capture or delivery.
  }
  /**
   * A listening event (design 对话路由 11.2): one finished sentence for Reality's voice channel, with
   * who it was said to. Fire and forget, never delays or affects the answer; a Hub without the
   * endpoint (404/405) stops being asked for this run.
   */
  submitTranscript(input: {text: string; startedAtMs: number | null; endedAtMs: number | null; pSelf: number | null; addressedTo: string | null}) {
    if (this.transcriptsRefused || !this.getConnectorCredentials() || !input.text.trim()) return
    void this.gateway<unknown>("/api/v1/phone/transcripts", {
      text: input.text.slice(0, 4000), started_at_ms: input.startedAtMs, ended_at_ms: input.endedAtMs,
      p_self: typeof input.pSelf === "number" && Number.isFinite(input.pSelf) ? input.pSelf : null,
      addressed_to: input.addressedTo,
    }, "POST").catch(error => {
      if (error instanceof GatewayHttpError && (error.status === 404 || error.status === 405)) this.transcriptsRefused = true
    })
  }
  async loadAddressingNames(signal?: AbortSignal): Promise<AddressingNames | null> {
    const generation = this.generation
    if (this.selectionRefused) return null
    try {
      const value = object(await this.gateway<unknown>("/api/v1/phone/addressing/names", undefined, "GET", signal))
      if (generation !== this.generation || this.selectionRefused) return null
      // Anything but the §8 shape is a Gateway without routing, never an empty name list.
      if (!Array.isArray(value.names)) {this.addressingSupported = false; return null}
      const names = value.names.map(object).filter(item => typeof item.name === "string" && item.name.trim())
        .map(item => ({name: String(item.name).trim(), owner: typeof item.owner === "string" ? item.owner : "",
          can_speak: item.can_speak === true,
          aliases: (Array.isArray(item.aliases) ? item.aliases : []).filter((alias): alias is string => typeof alias === "string" && !!alias.trim()).map(alias => alias.trim())}))
      this.addressingSupported = true
      return {version: typeof value.version === "string" || typeof value.version === "number" ? String(value.version) : "", names}
    } catch (error) {
      if (generation === this.generation && notFound(error)) this.addressingSupported = false
      throw error
    }
  }
  /**
   * Ask the Hub only who should answer (design 对话路由 §10, `deliver: false`): the Hub may get the
   * handler's session ready but neither delivers nor starts a run. The phone then hands the sentence
   * to its own chain (focus, input-preparations, messageActivity / runs.submit). Null: this Hub
   * cannot only choose — the caller keeps the old behaviour and the wake names are dropped.
   */
  /** The conversation voice currently goes to, if any. */
  focusedSessionId(): string | null {return this.state.focus?.sessionId ?? null}
  async selectRoute(input: RoutedUtterance, timeoutMs = ADDRESSING_TIMEOUT_MS): Promise<AddressingResult | null> {
    const generation = this.generation
    if (this.selectionRefused) return null
    const timing = {...this.newTiming(), native: input.native}
    const abort = new AbortController()
    const timer = this.timers.setTimeout(() => abort.abort(), timeoutMs)
    let value: JsonObject
    try {
      value = object(await this.measured(timing, "route_select", () => this.gateway<unknown>("/api/v1/phone/utterances", {
        text: input.text, wake: input.wake, wake_name: input.wake === "name" ? input.wakeName ?? null : null,
        p_self: typeof input.pSelf === "number" && Number.isFinite(input.pSelf) ? input.pSelf : null,
        started_at_ms: input.startedAtMs ?? null, ended_at_ms: input.endedAtMs ?? null,
        client_session_id: this.state.focus?.sessionId ?? null, deliver: false,
      }, "POST", abort.signal)))
    } catch (error) {
      if (generation === this.generation && selectionUnsupported(error)) {
        this.selectionRefused = true; this.addressingSupported = false; return null
      }
      throw error
    } finally {this.timers.clearTimeout(timer)}
    this.assertGeneration(generation)
    return parseRoute(value)
  }
  /**
   * Make a chosen handler the focused conversation, exactly as selecting it on the phone would:
   * its stream is open and its Activity known, so startUtterance locks onto it and voice
   * preparation targets it. The announcement is kept for its first output (§6).
   */
  async adoptRoute(result: AddressingResult, native?: NativeInputTiming): Promise<void> {
    const timing = {...this.newTiming(), native, sessionId: result.route.session_id ?? undefined}
    return this.measured(timing, "route_adopt", () => this.adoptSelectedRoute(result))
  }
  private async adoptSelectedRoute(result: AddressingResult): Promise<void> {
    const generation = this.generation
    const {route, announce} = result
    if (route.kind === "none" || !route.session_id) return
    const sessionId = route.session_id
    if (announce && (announce.earcon || announce.name)) {
      const now = this.now()
      this.announcements = [...this.announcements.filter(item => item.expiresAt > now && item.sessionId !== sessionId), {
        sessionId, activityId: route.activity_id ?? null,
        earcon: (announce.earcon === "assistant" || route.kind === "assistant" ? "assistant" : "experience") as PendingAnnouncement["earcon"],
        name: announce.name ?? null, expiresAt: now + ANNOUNCE_TTL_MS}].slice(-8)
    }
    if (!this.state.sessions.some(session => session.session_id === sessionId)) this.refreshSessionsInBackground()
    if (this.state.focus?.sessionId !== sessionId) this.update({focus: {sessionId, touchedAt: this.now()}})
    const known = this.state.activities[sessionId]
    const stale = route.activity_id ? known?.activity_id !== route.activity_id || !active(known) : known === undefined
    await this.withStream(sessionId, async stream => {
      if (!stale) return
      const snapshot = await stream.snapshot()
      if (generation === this.generation) this.acceptSnapshot(sessionId, snapshot)
    })
    this.assertGeneration(generation)
  }
  /**
   * POST one utterance for the Hub to route and deliver. Only for a handler the phone's own chain
   * cannot reach: a code Experience (no session; it receives the sentence on perception events).
   */
  async routeUtterance(input: RoutedUtterance): Promise<AddressingResult | null> {
    const generation = this.generation
    const abort = new AbortController()
    const timer = this.timers.setTimeout(() => abort.abort(), ADDRESSING_TIMEOUT_MS)
    let value: JsonObject
    try {
      value = object(await this.gateway<unknown>("/api/v1/phone/utterances", {
        text: input.text, wake: input.wake, wake_name: input.wake === "name" ? input.wakeName ?? null : null,
        p_self: typeof input.pSelf === "number" && Number.isFinite(input.pSelf) ? input.pSelf : null,
        started_at_ms: input.startedAtMs ?? null, ended_at_ms: input.endedAtMs ?? null,
        client_session_id: this.state.focus?.sessionId ?? null,
      }, "POST", abort.signal))
    } catch (error) {
      if (generation === this.generation && notFound(error)) return null
      throw error
    } finally {this.timers.clearTimeout(timer)}
    this.assertGeneration(generation)
    for (const fn of this.userSubmissionListeners) {
      try { fn() } catch { /* Optional observers must not prevent an accepted submission. */ }
    }
    return parseRoute(value)
  }
  /** A Hub-routed handler may live in a session this phone has not listed yet. */
  private refreshSessionsInBackground() {
    const generation = this.generation
    void Promise.resolve().then(() => this.client().sessions.list()).then(sessions => {
      if (generation === this.generation) this.update({sessions})
    }).catch(() => undefined)
  }
  /** Consumed by the first output of the announced handler (§6); later outputs speak plainly. */
  takeAnnouncement(target: {sessionId: string; activityId: string | null}): {earcon: string; name: string | null} | null {
    const now = this.now()
    this.announcements = this.announcements.filter(item => item.expiresAt > now)
    const index = this.announcements.findIndex(item => item.sessionId === target.sessionId &&
      (!item.activityId || !target.activityId || item.activityId === target.activityId))
    const match = index >= 0 ? index : this.announcements.findIndex(item => item.sessionId === null)
    if (match < 0) return null
    const [item] = this.announcements.splice(match, 1)
    return {earcon: item!.earcon, name: item!.name}
  }
  startUtterance(options: {wake?: boolean; native?: NativeInputTiming;
    target?: Pick<UtteranceLock, "sessionId" | "activityId">} = {}): Promise<UtteranceLock> {
    // Capture the selection synchronously, before a create/connect await can yield to navigation.
    const startedAt = this.now()
    const selected = options.target ? {sessionId: options.target.sessionId, touchedAt: startedAt} : this.state.focus
    const timing = this.newTiming()
    this.timing(timing, "input_prepare", "started", undefined, options.native)
    // A chosen route must not queue behind an unrelated ordinary chat still being created.
    return this.focusQueue.run(options.target ? `route:${options.target.sessionId}` : "focus", async () => {
      this.assertGeneration(timing.generation)
      this.timing(timing, "focus_queue", "completed", timing.startedAt)
      this.client()
      let target = selected ?? this.state.focus
      if (!target || (!options.target && options.wake && focusExpired(target, startedAt))) {
        const session = await this.measured(timing, "session_create", () => this.client().sessions.create({title: "新对话"}))
        this.assertGeneration(timing.generation)
        target = {sessionId: session.session_id, touchedAt: startedAt}
        this.update({sessions: [session, ...this.state.sessions]})
        if (this.state.focus === selected) this.update({focus: target})
        await this.measured(timing, "input_stream", () => this.streamFor(session.session_id))
        this.assertGeneration(timing.generation)
      }
      const sessionId = target.sessionId
      const activity = this.state.activities[sessionId]
      if (options.target?.activityId && (!active(activity) || activity?.activity_id !== options.target.activityId))
        throw new Error("原任务已经结束。这句话未转发到其他任务，请重新输入。")
      const lock: UtteranceLock = Object.freeze({
        id: this.id(),
        sessionId,
        activityId: options.target ? options.target.activityId : active(activity) ? activity!.activity_id : null,
        createdAt: startedAt,
      })
      this.locks.set(lock.id, lock)
      timing.clientMessageId = lock.id
      timing.sessionId = sessionId
      this.inputTimings.set(lock, timing)
      if (options.native?.utteranceId) {
        this.nativeInputIds.set(lock, options.native.utteranceId)
      }
      this.timing(timing, "input_prepare", "completed", timing.startedAt, options.native)
      if (this.state.focus?.sessionId === sessionId) this.update({focus: {sessionId, touchedAt: startedAt}})
      this.releaseIdleStreams()
      return lock
    }).catch(error => {this.timing(timing, "input_prepare", "failed", timing.startedAt, options.native); throw error})
  }
  abandonUtterance(lock: UtteranceLock) {
    this.nativeInputsByMessage.delete(lock.id)
    this.cancelVoicePreparation(lock)
    this.visualInput(lock, "abandoned")
    this.locks.delete(lock.id)
    this.releaseIdleStreams()
  }
  async submitText(text: string) {
    this.cancelVoicePreparation()
    const lock = await this.startUtterance()
    return this.submitUtterance(lock, text)
  }
  /** Developer conversation input uses the live handler, never an expired history's Chat fallback.
   * Only this typed entry waits for bounded route selection and its snapshot; native voice is unchanged.
   */
  async submitRealtimeText(text: string) {
    if (!text.trim()) return
    const generation = this.generation
    this.cancelVoicePreparation()
    const sessionId = this.state.focus?.sessionId
    const activity = sessionId ? this.state.activities[sessionId] : undefined
    let target: Pick<UtteranceLock, "sessionId" | "activityId">
    if (sessionId && active(activity)) {
      target = {sessionId, activityId: activity!.activity_id}
    } else {
      // Select only: the literal typed content is submitted exactly once below.
      const result = await this.selectRoute({text: "", wake: "kola"})
      this.assertGeneration(generation)
      if (!result?.route.session_id || !result.route.activity_id || result.route.kind === "none")
        throw new Error("实时对话暂未就绪，请稍后重试。")
      target = {sessionId: result.route.session_id, activityId: result.route.activity_id}
      await this.adoptRoute(result)
      this.assertGeneration(generation)
    }
    const lock = await this.startUtterance({target})
    return this.submitUtterance(lock, text)
  }
  async submitUtterance(lock: UtteranceLock, text: string) {
    if (this.locks.get(lock.id) !== lock) throw new Error("这次输入已提交或失效，请重新输入。")
    if (!text.trim()) {
      this.cancelVoicePreparation(lock)
      this.visualInput(lock, "abandoned")
      this.locks.delete(lock.id)
      return
    }
    // Addressing can replace a provisional lock. Bind only the lock actually submitted,
    // so native evidence never points to an abandoned message or a different session.
    const nativeInputId = this.nativeInputIds.get(lock)
    if (nativeInputId) {
      try {this.deps.inputMessageBound?.(nativeInputId, lock.sessionId, lock.id)} catch { /* Diagnostic only. */ }
      this.nativeInputsByMessage.set(lock.id, {utteranceId: nativeInputId, sessionId: lock.sessionId, generation: this.generation})
      while (this.nativeInputsByMessage.size > 128) this.nativeInputsByMessage.delete(this.nativeInputsByMessage.keys().next().value!)
    }
    this.observeVisualInput(lock, text.trim())
    this.visualInput(lock, "submitted")
    this.locks.delete(lock.id)
    const generation = this.generation
    const timing = this.inputTimings.get(lock) ?? this.newTiming()
    const queuedAt = this.monotonicNow()
    this.timing(timing, "submit_queue", "started")
    for (const fn of this.userSubmissionListeners) {
      try { fn() } catch { /* Optional observers must not prevent an accepted submission. */ }
    }
    return this.turns.run(lock.sessionId, async () => {
      this.assertGeneration(generation)
      this.timing(timing, "submit_queue", "completed", queuedAt)
      this.update({
        pendingSessions: [...this.state.pendingSessions.filter((id) => id !== lock.sessionId), lock.sessionId],
      })
      let observation: RunObservation | undefined
      try {
        await this.measured(timing, "input_stream", () => this.streamFor(lock.sessionId))
        this.assertGeneration(generation)
        if (lock.activityId) {
          const stream = await this.streamFor(lock.sessionId)
          const snapshot = await this.measured(timing, "activity_snapshot", () => stream.snapshot())
          if (snapshot.activity?.activity_id !== lock.activityId || !active(snapshot.activity)) {
            this.cancelVoicePreparation(lock)
            throw new Error("原任务已经结束。这句话未转发到其他任务，请重新输入。")
          }
          this.assertGeneration(generation)
          const {coordinator, prepared} = this.takeVoicePreparation(lock)
          await this.measured(timing, "activity_submit", async () => {
            if (coordinator && prepared) await coordinator.final({...prepared.input, revision: prepared.input.revision + 1, text: text.trim()})
            else await stream.messageActivity({activity_id: lock.activityId!, client_message_id: lock.id, text: text.trim()})
          })
        } else {
          observation = {generation, early: new Set(), hinted: false}
          this.runObservations.set(lock.sessionId, observation)
          const {coordinator, prepared} = this.takeVoicePreparation(lock)
          const submitted = await this.measured(timing, "run_submit", () => coordinator && prepared
            ? coordinator.final({...prepared.input, revision: prepared.input.revision + 1, text: text.trim()})
            : this.client().runs.submit(lock.sessionId, {client_message_id: lock.id, text: text.trim()}))
          if (!("run_id" in submitted)) throw new RuntimeClientError("invalid_runtime_run", "invalid_runtime_run", {outcomeUnknown: true})
          let run = submitted
          this.assertGeneration(generation)
          const nativeInputId = this.nativeInputIds.get(lock)
          if (nativeInputId) {
            try {this.deps.inputRunBound?.(nativeInputId, lock.sessionId, run.run_id)} catch { /* Diagnostic only. */ }
          }
          observation.runId = run.run_id
          observation.hinted = observation.early.has(run.run_id)
          observation.early.clear()
          this.update({
            runs: {
              ...this.state.runs,
              [lock.sessionId]: [
                ...(this.state.runs[lock.sessionId] ?? []).filter((item) => item.run_id !== run.run_id),
                run,
              ],
            },
          })
          this.refreshHistoryInBackground(lock.sessionId)
          let pollAt = this.monotonicNow() + 750
          let hintUsed = false
          while (!terminal(run)) {
            await this.waitForRunObservation(observation, pollAt, !hintUsed)
            if (generation !== this.generation) throw new Error("连接已关闭；已提交的任务状态可在重新连接后查看。")
            if (this.monotonicNow() < pollAt) hintUsed = true
            observation.hinted = false
            try {
              const current = await this.client().runs.get(run.run_id)
              this.assertGeneration(generation)
              if (current.run_id !== run.run_id || current.session_id !== lock.sessionId)
                throw new Error("任务状态身份不匹配，正在重新确认。")
              run = current
            } catch (error) {
              this.assertGeneration(generation)
              // An unsuccessful state read never means that the run is terminal.
              // Keep the same-session barrier and retry at the normal poll time.
              this.reportError(error)
              continue
            } finally {
              // At most one extra event-driven GET per polling interval, even
              // when distinct terminal event IDs arrive during a failed read.
              if (this.monotonicNow() >= pollAt) {pollAt = this.monotonicNow() + 750; hintUsed = false}
            }
            this.update({
              runs: {
                ...this.state.runs,
                [lock.sessionId]: [
                  ...(this.state.runs[lock.sessionId] ?? []).filter((item) => item.run_id !== run.run_id),
                  run,
                ],
              },
            })
          }
        }
        if (generation === this.generation) this.refreshHistoryInBackground(lock.sessionId)
      } catch (error) {
        // A rejected/unsent input has no live request to keep preparing. An uncertain
        // transport outcome still might have been accepted, so retain its preview.
        if (generation === this.generation && !(error instanceof RuntimeClientError && error.outcomeUnknown))
          this.visualInput(lock, "abandoned")
        throw error
      } finally {
        if (observation && this.runObservations.get(lock.sessionId) === observation) this.runObservations.delete(lock.sessionId)
        if (generation === this.generation) {
          this.update({pendingSessions: this.state.pendingSessions.filter((id) => id !== lock.sessionId)})
          this.releaseIdleStreams()
        }
      }
    })
  }
  async cancelRun(runId: string) {
    await this.client().runs.cancel(runId)
    await this.refresh()
  }
  async stopActivity(activity: ActivityView) {
    await this.withStream(activity.session_id, async (stream) => {
      const snapshot = await stream.stopActivity(activity.activity_id)
      this.acceptSnapshot(activity.session_id, snapshot)
    })
  }
  async decideApproval(approval: ToolApproval, decision: "allow_once" | "reject") {
    await this.withStream(approval.session_id, async (stream) => {
      await stream.decideApproval(approval.approval_id, decision)
      this.acceptSnapshot(approval.session_id, await stream.snapshot())
    })
  }
  async setDelegation(productId: string, enabled: boolean) {
    const entry = this.state.delegation.find((item) => item.product_id === productId)
    if (!entry?.delegation_contract) throw new Error("这个版本未声明委托启动，不能开启。仍可从手机手动启动。")
    await this.client().experiences.setDelegation(productId, {
      digest: entry.digest,
      enabled,
      authorization_source: "phone",
    })
    await this.refreshExperiences({force: true})
  }
  async startExperience(productId: string, userContext = "", providerProfileId?: string) {
    // Library IDs identify releases; Runtime identifies the installed package by its exact slug.
    const exact = this.state.experiences.find((item) => item.product_id === productId)
    const matches = exact ? [exact] : productId.startsWith("experience:")
      ? this.state.experiences.filter((item) => item.slug === productId.slice("experience:".length)) : []
    const product = matches.length === 1 ? matches[0] : undefined
    if (!product?.installed || !product.enabled) throw new Error("请先安装并启用这个 Experience。")
    const runtimeProductId = `experience:${product.slug}`
    if (productId.startsWith("experience:") && runtimeProductId !== productId)
      throw new Error("这个 Experience 的安装配置不一致，请刷新后再试。")
    const generation = this.generation, contextVersion = this.state.experienceContextVersion
    const assertCurrent = () => {
      if (generation !== this.generation || contextVersion !== this.state.experienceContextVersion ||
          !this.state.experiences.some(item => item.product_id === product.product_id && item.slug === product.slug && item.installed && item.enabled))
        throw new Error("账号或安装状态已变化，请重新开启这个 Experience。")
    }
    const client = this.client()
    const config = await client.experiences.config(product.product_id)
    assertCurrent()
    if (config.product_id !== product.product_id || config.slug !== product.slug)
      throw new Error("这个 Experience 的安装配置不一致，请刷新后再试。")
    const realtime = config.mode === "realtime"
    const startToken = {generation, contextVersion}
    const startingHere = this.realtimeExperienceStarting?.generation === generation &&
      this.realtimeExperienceStarting.contextVersion === contextVersion
    if (
      realtime && (startingHere ||
        Object.values(this.state.activities).some((item) => active(item) && item?.experience_mode === "realtime"))
    )
      throw new Error("已有实时任务正在运行。请先在手机停止它，再启动新的实时任务。")
    if (realtime) this.realtimeExperienceStarting = startToken
    try {
      const requiresMedia = config.input_kind === "media"
      if (requiresMedia && !this.sourceFactory)
        throw new Error("眼镜采集尚未就绪。请连接眼镜并选择可用的音画模式后再启动。")
      const source = this.sourceFactory
        ? await this.sourceFactory(config)
        : {kind: "glass_live" as const, has_audio: false, has_video: false, monotonic_origin_ms: this.now()}
      assertCurrent()
      // The glasses may give fewer tracks than the Experience asked for (Meta cannot hear and
      // see at once): subscribe only to what the source really carries.
      const policy = config.observation_policy
        ? {
            ...config.observation_policy,
            visual: {...config.observation_policy.visual, source_enabled: config.observation_policy.visual?.source_enabled === true && source.has_video},
            audio: {...config.observation_policy.audio, source_enabled: config.observation_policy.audio?.source_enabled === true && source.has_audio},
            ...(source.has_audio && source.has_video ? {} : {conditional: {...config.observation_policy.conditional, enabled: false}}),
          }
        : null
      const session = await client.sessions.create({title: product.name})
      assertCurrent()
      this.update({sessions: [session, ...this.state.sessions]})
      return await this.withStream(session.session_id, async (stream) => {
        assertCurrent()
        const accepted = await stream.startActivity({
          instruction: config.instruction,
          source,
          observation_policy: policy ?? {
            policy_id: `guardian_${productId}`,
            visual: {source_enabled: false},
            audio: {source_enabled: false},
          },
          experience_product_id: runtimeProductId,
          experience_user_context: userContext.trim(),
          skill_names: config.skill_names,
          request_id: this.id(),
          ...(providerProfileId ? {provider_profile_id: providerProfileId} : {}),
        })
        assertCurrent()
        this.acceptSnapshot(session.session_id, {
          activity: accepted.activity,
          source: accepted.source,
          approvals: [],
        })
        return accepted
      })
    } finally {
      if (realtime && this.realtimeExperienceStarting === startToken) this.realtimeExperienceStarting = undefined
    }
  }
}
