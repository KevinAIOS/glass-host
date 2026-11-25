import {defaultRuntimeTimers, type RuntimeTimers} from "./types.js";
import {RuntimeClientError} from "./errors.js"
import type {ActivityMessageReceipt, FetchTransport, ImagePart, RunSubmit, RunView, RuntimeClientOptions} from "./types.js"
import type {CandidateCapabilities, InputCandidateTransport, InputImageRef, InputSnapshot} from "./input-overlap.js"

type CandidateReceipt = {sessionId: string; scope: string; turnId: string; expiresAt: number}
export type RuntimeInputRunOptions = Omit<RunSubmit, "client_message_id" | "text" | "content_parts">
export type RuntimeInputSubmission = RunView | ActivityMessageReceipt
type ActivityInputSubmission = {activity_id: string; client_message_id: string; text: string; skill_names?: string[]}
export type RuntimeInputCandidateTransportOptions = {
  baseUrl: string
  /** The same bearer-token source accepted by RuntimeClient; never persisted. */
  token?: RuntimeClientOptions["token"]
  /** Legacy full-header alternative. Do not combine with token. */
  authorization?: () => string | undefined | Promise<string | undefined>
  fetch?: FetchTransport
  timers?: RuntimeTimers
  /** Capability, metadata and speculative preparation deadline. */
  timeoutMs?: number
  /** Formal submission deadline, independent of speculative work; defaults to 30 seconds. */
  confirmTimeoutMs?: number
  /** Copied at construction and used unchanged for preparation and final submission. */
  runOptions?: RuntimeInputRunOptions
  /** Resolve already authorized payload metadata, including its actual MIME type. */
  resolveImage?: (image: InputImageRef, snapshot: InputSnapshot, signal?: AbortSignal) => ImagePart | Promise<ImagePart>
  error?: (error: unknown) => void
}

export class RuntimeInputTransportError extends RuntimeClientError {
  constructor(code: string, status?: number, outcomeUnknown = false) {
    super(code, code, {status, outcomeUnknown})
    this.name = "RuntimeInputTransportError"
  }
}

// Run options contain only protocol fields; avoid a structuredClone dependency
// in mobile hosts and do not accept input/identity overrides through extra keys.
function copyRunOptions(value: RuntimeInputRunOptions): RuntimeInputRunOptions {
  return {
    ...(value.schema_version === undefined ? {} : {schema_version: value.schema_version}),
    ...(value.allowed_tool_ids === undefined ? {} : {allowed_tool_ids: value.allowed_tool_ids === null ? null : [...value.allowed_tool_ids]}),
    ...(value.skill_names === undefined ? {} : {skill_names: [...value.skill_names]}),
    ...(value.budget === undefined ? {} : {budget: {...value.budget}}),
    ...(value.provider_profile_id === undefined ? {} : {provider_profile_id: value.provider_profile_id}),
  }
}

function scopeKey(snapshot: InputSnapshot) {
  return JSON.stringify([snapshot.scope.sessionId, snapshot.scope.activityId, snapshot.scope.generation])
}
function pathId(value: string) {
  if (!value || value === "." || value === ".." || value.length > 512) throw new RuntimeInputTransportError("invalid_runtime_identity")
  return encodeURIComponent(value)
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Opt-in input preparation over public Runtime endpoints. Construction performs no network calls. */
export class RuntimeInputCandidateTransport implements InputCandidateTransport<RuntimeInputSubmission> {
  private readonly timers: RuntimeTimers
  private readonly baseUrl: string
  private readonly fetch: FetchTransport
  private readonly timeoutMs: number
  private readonly confirmTimeoutMs: number
  private readonly runOptions: RuntimeInputRunOptions
  private capabilities: CandidateCapabilities | null = null
  private readonly candidates = new Map<string, CandidateReceipt>()
  private preparationPending = false
  private cancellationsPending = 0
  private preparationCleanupFailed = false
  private readonly preparationIdleWaiters = new Set<() => void>()

  constructor(private readonly options: RuntimeInputCandidateTransportOptions) {
    this.timers = options.timers ?? defaultRuntimeTimers
    const url = new URL(options.baseUrl)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new RuntimeInputTransportError("invalid_runtime_base_url")
    }
    this.baseUrl = url.toString().replace(/\/+$/, "")
    const fetcher = options.fetch ?? globalThis.fetch
    if (!fetcher) throw new RuntimeInputTransportError("runtime_transport_unavailable")
    this.fetch = fetcher as FetchTransport
    this.timeoutMs = options.timeoutMs ?? 5000
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 15_000) {
      throw new RuntimeInputTransportError("invalid_runtime_timeout")
    }
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 30_000
    if (!Number.isFinite(this.confirmTimeoutMs) || this.confirmTimeoutMs <= 0 || this.confirmTimeoutMs > 2_147_483_647) {
      throw new RuntimeInputTransportError("invalid_runtime_confirmation_timeout")
    }
    if (options.token !== undefined && options.authorization !== undefined) {
      throw new RuntimeInputTransportError("invalid_runtime_authorization")
    }
    this.runOptions = copyRunOptions(options.runOptions ?? {})
  }

  async loadCapabilities(signal?: AbortSignal): Promise<CandidateCapabilities> {
    this.capabilities = null
    const value = await this.request("/api/v1/input-preparations/capabilities", "GET", undefined, signal)
    if (!record(value) || typeof value.inputCandidates !== "boolean" || typeof value.chatCandidatesOnly !== "boolean") {
      throw new RuntimeInputTransportError("invalid_runtime_capabilities")
    }
    if (value.activityCandidates !== undefined && typeof value.activityCandidates !== "boolean") {
      throw new RuntimeInputTransportError("invalid_runtime_capabilities")
    }
    return this.capabilities = Object.freeze({inputCandidates: value.inputCandidates, chatCandidatesOnly: value.chatCandidatesOnly,
      ...(value.activityCandidates === undefined ? {} : {activityCandidates: value.activityCandidates})})
  }

  /** A cancelled prepare can still own HTTP until its late ID has been deleted. */
  whenPreparationIdle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new RuntimeInputTransportError("runtime_request_aborted"))
    if (this.preparationCleanupFailed) return Promise.reject(new RuntimeInputTransportError("runtime_preparation_cleanup_failed"))
    if (!this.preparationPending && !this.cancellationsPending) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (error?: RuntimeInputTransportError) => {
        this.timers.clearTimeout(timer)
        signal.removeEventListener("abort", aborted)
        this.preparationIdleWaiters.delete(idle)
        if (error) reject(error)
        else resolve()
      }
      const idle = () => finish(this.preparationCleanupFailed ? new RuntimeInputTransportError("runtime_preparation_cleanup_failed") : undefined)
      const aborted = () => finish(new RuntimeInputTransportError("runtime_request_aborted"))
      const timer = this.timers.setTimeout(() => finish(new RuntimeInputTransportError("runtime_request_timeout")), this.timeoutMs)
      this.preparationIdleWaiters.add(idle)
      signal.addEventListener("abort", aborted, {once: true})
    })
  }

  private releasePreparation() {
    this.preparationPending = false
    this.notifyPreparationIdle()
  }

  private notifyPreparationIdle() {
    if (!this.preparationCleanupFailed && (this.preparationPending || this.cancellationsPending)) return
    for (const ready of [...this.preparationIdleWaiters]) ready()
  }

  async prepare(snapshot: InputSnapshot, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) throw new RuntimeInputTransportError("runtime_request_aborted")
    if (this.capabilities?.inputCandidates !== true || (snapshot.scope.activityId !== null && !this.supportsActivities())) return null
    if (this.preparationPending || this.cancellationsPending || this.preparationCleanupFailed) return null
    this.pruneReceipts()
    if (this.candidates.size >= 64) return null
    this.preparationPending = true
    let dispatched = false
    try {
      const body = await this.submission(snapshot, signal)
      if (signal.aborted) throw new RuntimeInputTransportError("runtime_request_aborted")
      const sessionId = snapshot.scope.sessionId
      const endpoint = `/api/v1/sessions/${pathId(sessionId)}/input-preparations`
      dispatched = true
      const value = await this.request(endpoint, "POST", body, signal, async late => {
        try {
          const id = this.preparationId(late)
          if (id !== null) {
            this.remember(id, snapshot)
            await this.cancel(id)
          }
        } catch (error) {this.preparationCleanupFailed = true;throw error}
      }, () => this.releasePreparation())
      const candidateId = this.preparationId(value)
      if (candidateId !== null) this.remember(candidateId, snapshot)
      if (signal.aborted) {
        if (candidateId !== null) await this.cancel(candidateId)
        throw new RuntimeInputTransportError("runtime_request_aborted")
      }
      return candidateId
    } finally {
      if (!dispatched) this.releasePreparation()
    }
  }

  async cancel(candidateId: string): Promise<void> {
    const receipt = this.candidates.get(candidateId)
    if (!receipt) return
    this.candidates.delete(candidateId)
    this.cancellationsPending++
    try {
      await this.request(
        `/api/v1/sessions/${pathId(receipt.sessionId)}/input-preparations/${pathId(candidateId)}`,
        "DELETE",
      )
    } catch (error) {this.preparationCleanupFailed = true;throw error}
    finally {this.cancellationsPending--;this.notifyPreparationIdle()}
  }

  async confirm(candidateId: string | null, snapshot: InputSnapshot, signal: AbortSignal): Promise<RuntimeInputSubmission> {
    if (signal.aborted) throw new RuntimeInputTransportError("runtime_request_aborted")
    const body = await this.submission(snapshot, signal)
    const sessionId = snapshot.scope.sessionId
    const receipt = candidateId === null ? undefined : this.candidates.get(candidateId)
    if (receipt && (receipt.scope !== scopeKey(snapshot) || receipt.turnId !== snapshot.turnId)) {
      throw new RuntimeInputTransportError("candidate_scope_mismatch")
    }
    const activityId = snapshot.scope.activityId
    const endpoint = candidateId === null
      ? activityId === null ? `/api/v1/sessions/${pathId(sessionId)}/runs`
        : `/api/v1/sessions/${pathId(sessionId)}/activities/${pathId(activityId)}/messages`
      : `/api/v1/sessions/${pathId(sessionId)}/input-preparations/${pathId(candidateId)}/confirm`
    if (candidateId !== null) this.candidates.delete(candidateId)
    // An abort/error is an uncertain submission. Never fall back or retry here:
    // the server may already have accepted a run with approved tool execution.
    const finalBody = candidateId === null && "activity_id" in body
      ? {client_message_id: body.client_message_id, text: body.text,
        ...(body.skill_names === undefined ? {} : {skill_names: body.skill_names})} : body
    const value = await this.request(endpoint, "POST", finalBody, signal, undefined, undefined, true, this.confirmTimeoutMs)
    if (activityId !== null) {
      if (!record(value) || value.activity_id !== activityId || value.session_id !== sessionId ||
          value.client_message_id !== snapshot.turnId || value.status !== "accepted") {
        throw new RuntimeInputTransportError("invalid_runtime_activity_receipt", undefined, true)
      }
      return value as unknown as ActivityMessageReceipt
    }
    if (!record(value) || typeof value.run_id !== "string" || value.session_id !== sessionId ||
        !["created", "running", "waiting", "completed", "failed", "cancelled"].includes(String(value.status))) {
      throw new RuntimeInputTransportError("invalid_runtime_run", undefined, true)
    }
    return value as unknown as RunView
  }

  private remember(candidateId: string, snapshot: InputSnapshot) {
    this.candidates.set(candidateId, {sessionId: snapshot.scope.sessionId, scope: scopeKey(snapshot),
      turnId: snapshot.turnId, expiresAt: Date.now() + 15_000})
  }

  private pruneReceipts() {
    for (const [id, value] of this.candidates) if (value.expiresAt <= Date.now()) this.candidates.delete(id)
  }

  private preparationId(value: unknown): string | null {
    if (!record(value) || !["preparing", "unavailable"].includes(String(value.status)) ||
        (value.candidate_id !== null && typeof value.candidate_id !== "string")) {
      throw new RuntimeInputTransportError("invalid_runtime_preparation")
    }
    if (value.status === "unavailable" && value.candidate_id === null) return null
    if (value.status !== "preparing" || typeof value.candidate_id !== "string") {
      throw new RuntimeInputTransportError("invalid_runtime_preparation")
    }
    pathId(value.candidate_id)
    return value.candidate_id
  }

  private supportsActivities() {
    return this.capabilities?.inputCandidates === true && this.capabilities.chatCandidatesOnly === false &&
      this.capabilities.activityCandidates === true
  }

  private async submission(snapshot: InputSnapshot, signal: AbortSignal): Promise<RunSubmit | ActivityInputSubmission> {
    if (signal.aborted) throw new RuntimeInputTransportError("runtime_request_aborted")
    pathId(snapshot.scope.sessionId)
    if (!snapshot.turnId || !snapshot.text.length || snapshot.text.length > 16_000 || snapshot.imageRefs.length > 8 ||
        !Number.isSafeInteger(snapshot.scope.generation) || snapshot.scope.generation < 0) {
      throw new RuntimeInputTransportError("invalid_runtime_input")
    }
    if (snapshot.scope.activityId !== null) {
      if (!this.supportsActivities()) throw new RuntimeInputTransportError("activity_input_not_supported")
      pathId(snapshot.scope.activityId)
      if (snapshot.text.length > 4000 || snapshot.turnId.length > 200) throw new RuntimeInputTransportError("invalid_runtime_input")
      // Activity media belongs to its existing source/inbox. Never silently turn
      // a Run's model, tool, budget or image options into Activity overrides.
      if (snapshot.imageRefs.length) throw new RuntimeInputTransportError("activity_image_input_not_supported")
      return {activity_id: snapshot.scope.activityId, client_message_id: snapshot.turnId, text: snapshot.text,
        ...(this.runOptions.skill_names === undefined ? {} : {skill_names: [...this.runOptions.skill_names]})}
    }
    for (const image of snapshot.imageRefs) {
      if (!this.options.resolveImage || !image.ref.startsWith("payload:image:") ||
          !Number.isSafeInteger(image.version) || image.version < 0) throw new RuntimeInputTransportError("image_metadata_required")
    }
    const images = snapshot.imageRefs.length ? await this.resolveImages(snapshot, signal) : []
    return {...copyRunOptions(this.runOptions), client_message_id: snapshot.turnId, text: snapshot.text,
      ...(images.length ? {content_parts: images} : {})}
  }

  private resolveImages(snapshot: InputSnapshot, signal: AbortSignal): Promise<ImagePart[]> {
    const controller = new AbortController()
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: unknown | undefined
      const cleanup = () => {this.timers.clearTimeout(timer);signal.removeEventListener("abort", abort)}
      const fail = (error: RuntimeInputTransportError) => {
        if (settled) return
        settled = true
        cleanup()
        controller.abort()
        reject(error)
      }
      const abort = () => fail(new RuntimeInputTransportError("runtime_request_aborted"))
      signal.addEventListener("abort", abort, {once: true})
      if (signal.aborted) {abort();return}
      timer = this.timers.setTimeout(() => fail(new RuntimeInputTransportError("image_metadata_timeout")), this.timeoutMs)
      // The input limit is eight. Start them together, then retain input order
      // regardless of the order in which authorized metadata becomes available.
      const operation = Promise.all(snapshot.imageRefs.map(async (image): Promise<ImagePart> => {
        if (controller.signal.aborted) throw new RuntimeInputTransportError("runtime_request_aborted")
        const part = await this.options.resolveImage!(image, snapshot, controller.signal)
        if (part.type !== "image" || part.payload_ref !== image.ref ||
            !["image/jpeg", "image/png", "image/webp"].includes(part.media_type) ||
            (image.sha256 !== undefined && part.sha256?.toLowerCase() !== image.sha256.toLowerCase()) ||
            (part.sha256 != null && !/^[a-fA-F0-9]{64}$/.test(part.sha256)) ||
            (part.media_time_ms != null && (!Number.isSafeInteger(part.media_time_ms) || part.media_time_ms < 0))) {
          throw new RuntimeInputTransportError("image_metadata_mismatch")
        }
        return {type: "image", media_type: part.media_type, payload_ref: part.payload_ref,
          ...(part.media_time_ms == null ? {} : {media_time_ms: part.media_time_ms}),
          ...(part.sha256 == null ? {} : {sha256: part.sha256.toLowerCase()})}
      }))
      void operation.then(images => {
        if (settled) return
        settled = true
        cleanup()
        resolve(images)
      }, error => fail(error instanceof RuntimeInputTransportError
        ? error : new RuntimeInputTransportError("image_metadata_failed")))
    })
  }

  private request(
    path: string, method: string, body?: unknown, signal?: AbortSignal,
    latePreparation?: (value: unknown) => Promise<void>,
    finished?: () => void,
    uncertainSubmission = false,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    if (signal?.aborted) {
      finished?.()
      return Promise.reject(new RuntimeInputTransportError("runtime_request_aborted"))
    }
    const controller = new AbortController()
    return new Promise((resolve, reject) => {
      let settled = false
      let dispatched = false
      let finishedOnce = false
      const finish = () => {if (!finishedOnce) {finishedOnce = true;finished?.()}}
      const failure = (code: string, status?: number) => new RuntimeInputTransportError(code, status,
        uncertainSubmission && dispatched && (status === undefined || status >= 500))
      const abort = () => {
        if (settled) return
        settled = true
        // Let preparation finish within its independent deadline so a late ID
        // can be deleted. Confirmation is never retried after an abort.
        if (!latePreparation || !dispatched) controller.abort()
        reject(failure("runtime_request_aborted"))
        if (!dispatched) {cleanup();finish()}
      }
      signal?.addEventListener("abort", abort, {once: true})
      const timer = this.timers.setTimeout(() => {
        controller.abort()
        if (!settled) {
          settled = true
          reject(failure("runtime_request_timeout"))
        }
        if (!dispatched) {cleanup();finish()}
      }, timeoutMs)
      const cleanup = () => {this.timers.clearTimeout(timer);signal?.removeEventListener("abort", abort)}
      const operation = (async () => {
        const headers: Record<string, string> = {Accept: "application/json"}
        let authorization: string | undefined
        try {
          if (this.options.authorization) authorization = await this.options.authorization()
          else {
            const token = typeof this.options.token === "function" ? await this.options.token() : this.options.token
            if (token) authorization = `Bearer ${token}`
          }
        } catch {throw new RuntimeInputTransportError("runtime_authorization_unavailable")}
        // An asynchronous credential source must not dispatch after cancellation
        // or consume the request's bounded deadline without being checked again.
        if (settled || controller.signal.aborted || signal?.aborted) throw failure("runtime_request_aborted")
        if (authorization) headers.Authorization = authorization
        if (body !== undefined) headers["Content-Type"] = "application/json"
        const init = {method, headers, signal: controller.signal,
          ...(body === undefined ? {} : {body: JSON.stringify(body)}), redirect: "error" as const}
        dispatched = true
        const response = await this.fetch(`${this.baseUrl}${path}`, init)
        const raw = await response.text()
        if (!response.ok) {
          throw failure("runtime_http_error", response.status)
        }
        let value: unknown
        try {value = JSON.parse(raw)}
        catch {throw failure("invalid_runtime_response")}
        // Validate candidate identity before releasing the shared gate, including
        // late malformed responses that never reach the cleanup callback.
        if (latePreparation) this.preparationId(value)
        return value
      })()
      void operation.then(async value => {
        cleanup()
        if (settled) {
          if (latePreparation) {
            try {await latePreparation(value)} catch (error) {try {this.options.error?.(error)} catch {}}
          }
          finish()
          return
        }
        settled = true
        finish()
        resolve(value)
      }, error => {
        cleanup()
        if (latePreparation && dispatched && (!(error instanceof RuntimeInputTransportError) ||
            error.status === undefined || error.status >= 500)) this.preparationCleanupFailed = true
        finish()
        if (settled) return
        settled = true
        reject(error instanceof RuntimeInputTransportError ? error : failure("runtime_network_error"))
      })
    })
  }
}
