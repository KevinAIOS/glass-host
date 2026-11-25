import {RealtimeAudioController, validateAudioInput, type AudioInputConfig} from "./realtime-audio"
import {realityTiming} from "../diagnostics/reality-timing"
import {ProgramFrames, LEGACY_PROGRAM_RETENTION_MS, programRetentionMs, validProgramRetention, type ProgramBinding} from "./program-frames"
import type {PerceptionFrame, Subscriber} from "./bus"
import type {Layer2Controller, Layer2Native} from "./layer2"
import {Layer2NativeLeaseManager, type Layer2NativeLease, type ReleasableLayer2Native} from "./layer2-native-lease"
import {RealtimeNode, configuration} from "./realtime-core/protocol"
import {mobileClipProcessor} from "./realtime-core/mobileclip"

const ROOT = "/api/v1/phone/perception/realtime-node"
const OWNER = "aios.reality.realtime-node"
let clientSequence = 0
const newClientSession = () => `phone-${Date.now().toString(36)}-${++clientSequence}-${Math.random().toString(36).slice(2,10)}`
type InvalidationReason = "external" | "stop" | "poll_failed" | "authority_missing" | "legacy_fallback" | "identity_changed" | "configured_ack_conflict" | "report_failed"
// Exact protocol codes only: distinguish source churn from node rejection without
// logging arbitrary server messages, credentials, or introducing another request.
const knownTransportFailures = new Set(["RUNTIME_HTTP_FAILED", "RUNTIME_HTTP_REJECTED", "RUNTIME_HTTP_REDIRECT",
  "AbortError", "PHONE_AUTH_CHANGED", "PHONE_AUTH_REQUIRED", "AIOS_PAUSED", "Request aborted",
  "SOURCE_LEASE_CHANGED", "SOURCE_REPLACED", "REALITY_SOURCE_EXPIRED", "NODE_REJECTED",
  "NODE_INIT_TIMEOUT", "NODE_TRANSPORT_CLOSED", "NODE_TRANSPORT_CHANGED", "NODE_TRANSPORT_CAPACITY"])
const transportFailure = (error: unknown) => {
  const e = error as {code?: unknown; name?: unknown; message?: unknown; status?: unknown} | null
  return {status: typeof e?.status === "number" ? e.status : null,
    code: [e?.code, e?.name, e?.message].find(value => typeof value === "string" && knownTransportFailures.has(value)) ?? "UNCLASSIFIED"}
}
type Config = {protocol: string; node_id: string; session_id: string; revision: number; lease_id: string; enabled: boolean; fps: number; input_only?: boolean; legacy_coexist?: boolean; conditions: any[]; programs?: ProgramBinding[]; audio_input?: AudioInputConfig}
type Deps = {
  native: ReleasableLayer2Native | null
  legacy(native: Layer2Native | null): Layer2Controller
  request(path: string, method: "GET" | "POST", body?: unknown, signal?: AbortSignal): Promise<any>
  lease(): Promise<{lease_id: string} | null>
  bus: {subscribe(s: Subscriber): () => void; unsubscribe(id: string): void}
  deviceKey(): string | null
  canCompute(): boolean
  maxFps(): number
  now(): number
  timingScope?(): string
  timers: {setInterval(fn: () => void, ms: number): unknown; clearInterval(id: unknown): void}
  log(event: string, detail: Record<string, unknown>): void
  error(error: unknown): void
}

/** Host adapter only: the v0 node/model processor below are reused unchanged.
 * Capture remains on the existing Bus. Tap stages bytes before file disposal;
 * score and network work never run in tap or hold the shared capture callback.
 */
export class PhoneRealtimeController {
  private audio: RealtimeAudioController
  private manager: Layer2NativeLeaseManager | null
  private held: Layer2NativeLease | null = null
  private legacy: Layer2Controller
  private legacyActive = false
  private coexist = false
  private forwarding = false
  private node: any = null
  private config: Config | null = null
  private started = false
  private generation = 0
  private clientSession = newClientSession()
  private timer: unknown
  private polling: Promise<void> | null = null
  private refreshRequested = false
  private drain: Promise<void> = Promise.resolve()
  private inference: Promise<void> | null = null
  private staging: Promise<void> | null = null
  private staged: {id: number; at: number; generation: number} | null = null
  private requests = new Set<AbortController>()
  private sends = new Set<Promise<unknown>>()
  private programFrames: ProgramFrames
  private programSequences = new Map<string, number>()
  private programReports = 0
  private inputSequence = 0
  private device: string | null = null
  private approvedAt = -Infinity
  private periodMs = 500
  private lastFrameAt = -Infinity
  private retainedInputDeadline: number | null = null
  private subscribed = false
  private computeAllowed: boolean | null = null
  private blockedTaps = 0
  private metrics = {scored: 0, inputFrames: 0, submitted: 0, rejected: 0}
  constructor(private deps: Deps) {
    this.audio = new RealtimeAudioController({bus: deps.bus, now: deps.now, account: () => deps.timingScope?.() ?? "",
      allowed: () => this.started && !!this.config?.enabled && this.config.audio_input?.enabled === true &&
        this.device === deps.deviceKey() && this.deps.now() - this.approvedAt < 10_000,
      request: (path, method, body, signal) => deps.request(path, method, body, signal), log: deps.log, error: deps.error})
    this.programFrames = new ProgramFrames(deps.now)
    this.manager = deps.native ? new Layer2NativeLeaseManager(deps.native,
      event => deps.log("AIOS_LAYER2_NATIVE_LEASE", {...event, at_ms: deps.now()})) : null
    const owned = (): Layer2Native => {
      if (!this.legacyActive || this.held?.owner !== "legacy") throw Error("LAYER2_NATIVE_LEASE_CLOSED")
      return this.held.native
    }
    this.legacy = deps.legacy(deps.native ? {
      status: () => owned().status(), setConditions: c => owned().setConditions(c),
      stageFile: u => owned().stageFile(u), score: s => owned().score(s),
    } : null)
  }
  start() {
    if (this.started) return
    this.started = true
    this.timer = this.deps.timers.setInterval(() => {
      // Poll can be awaiting native work or an ACK. Its pending promise must not
      // extend the old approval that temporarily keeps the camera open.
      if (this.retainedInputDeadline !== null && this.deps.now() >= this.retainedInputDeadline) this.releaseInput()
      this.audio.tick()
      void this.poll()
    }, 2000)
    void this.poll()
  }
  stop() {void this.stopAndDrain().catch(this.deps.error)}
  stopAndDrain(): Promise<void> {
    this.started = false
    if (this.timer !== undefined) this.deps.timers.clearInterval(this.timer)
    this.timer = undefined
    return this.invalidate({reason: "stop"})
  }
  /** Called on device detach/change; old frames must not cross the device boundary. */
  invalidate({renewSession = true, reason = "external", preserveLegacy = false}: {renewSession?: boolean; reason?: InvalidationReason; preserveLegacy?: boolean} = {}): Promise<void> {
    this.phase("invalidate", {reason, renew_session: renewSession})
    this.programFrames.clear(); this.programSequences.clear()
    ++this.generation
    this.refreshRequested = false
    if (renewSession) this.clientSession = newClientSession()
    this.releaseInput()
    const audioDrain = this.audio.stopAndDrain()
    for (const a of this.requests) a.abort()
    const keepLegacy = preserveLegacy && this.legacyActive && this.held?.owner === "legacy"
    if (!keepLegacy) this.legacy.stop()
    this.config = null; this.forwarding = false; this.staged = null; this.approvedAt = -Infinity; this.lastFrameAt = -Infinity
    const node = this.node; this.node = null
    const held = keepLegacy ? null : this.held
    if (!keepLegacy) {this.held = null; this.legacyActive = false; this.coexist = false}
    const inference = this.inference, staging = this.staging
    this.drain = this.drain.then(async () => {
      await audioDrain
      if (!keepLegacy) await this.legacy.stopAndDrain()
      await node?.stop()
      await Promise.allSettled([inference, staging].filter(Boolean) as Promise<unknown>[])
      await held?.release()
    })
    return this.drain
  }
  private releaseInput() {
    this.retainedInputDeadline = null
    this.deps.bus.unsubscribe(OWNER); this.subscribed = false
  }
  private phase(stage: string, detail: Record<string, unknown> = {}) {
    this.deps.log("AIOS_REALITY_NODE_PHASE", {stage, generation: this.generation,
      revision: this.config?.revision ?? null, started: this.started,
      staging: !!this.staging, inference: !!this.inference, deliveries: this.sends.size, ...detail})
  }
  private async request(path: string, method: "GET" | "POST", body?: unknown) {
    const abort = new AbortController(); this.requests.add(abort)
    try {return await this.deps.request(path, method, body, abort.signal)}
    finally {this.requests.delete(abort)}
  }
  poll(): Promise<void> {
    if (!this.started) return Promise.resolve()
    if (this.polling) return this.polling
    const job = this.refresh().catch(async error => {
      this.phase("poll.failed", transportFailure(error))
      await this.invalidate({reason: "poll_failed", preserveLegacy: true})
      this.deps.error(error)
    }).finally(() => {
      if (this.polling === job) this.polling = null
      if (this.refreshRequested && this.started) {
        this.refreshRequested = false
        void this.poll()
      }
    })
    this.polling = job; return job
  }
  private async refresh() {
    this.phase("drain.begin")
    await this.drain
    this.phase("drain.end")
    if (!this.started) return
    const epoch = this.generation
    const leaseStart = this.deps.now()
    this.phase("lease.begin")
    const lease = await this.deps.lease()
    this.phase("lease.end", {elapsed_ms: this.deps.now() - leaseStart, available: !!lease, epoch})
    if (!this.started || epoch !== this.generation) return
    const device = this.deps.deviceKey()
    if (!lease || !device) {await this.invalidate({reason: "authority_missing"}); return}
    let doc: Config
    const configStart = this.deps.now()
    this.phase("config.begin", {epoch})
    const configPath = `${ROOT}/config?lease_id=${encodeURIComponent(lease.lease_id)}&client_session=${encodeURIComponent(this.clientSession)}&material_supplements=true&legacy_coexist=true`
    try {
      try {doc = await this.request(configPath, "GET")}
      catch (error) {
        const transport = error as {code?: unknown; status?: unknown; name?: unknown}
        if (!this.started || epoch !== this.generation) return
        if (transport?.code !== "RUNTIME_HTTP_FAILED" || transport.status != null || transport.name === "AbortError") throw error
        // One read-only recovery for a failed native exchange. The exact same
        // authority is reused; existing approval expiry is never extended here.
        this.phase("config.retry", {epoch})
        doc = await this.request(configPath, "GET")
      }
    }
    catch (error) {
      if (!this.started || epoch !== this.generation) return
      if ((error as {status?: number}).status !== 404) throw error
      if (this.legacyActive && this.device === device) {
        if (this.coexist && this.node) await this.invalidate({reason:"legacy_fallback",preserveLegacy:true})
        return
      }
      const draining = this.invalidate({renewSession: false, reason: "legacy_fallback"}), expected = this.generation
      await draining
      if (!this.started || expected !== this.generation || device !== this.deps.deviceKey()) return
      this.device = device; this.held = this.manager?.acquire("legacy") ?? null
      this.legacyActive = true; this.legacy.start()
      return
    }
    if (!this.started || epoch !== this.generation) return
    this.phase("config.end", {elapsed_ms: this.deps.now() - configStart, next_revision: doc.revision, epoch})
    configuration(doc)
    validateAudioInput(doc.audio_input)
    if(doc.programs!==undefined && (!Array.isArray(doc.programs)||doc.programs.length>32||new Set(doc.programs.map(p=>p?.binding_id)).size!==doc.programs.length||doc.programs.some(p=>
      !p||![p.program_id,p.binding_id,p.experience_slug,p.package_name,p.mount_id,p.subscription?.id].every(v=>typeof v==="string"&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v))||
      !validProgramRetention(p.retention_ms)||!Number.isSafeInteger(p.generation)||p.generation<1||!Number.isSafeInteger(p.subscription?.version)||p.subscription.version<1)))throw Error("REALITY_PROGRAM_CONFIG_INVALID")
    if (doc.lease_id !== lease.lease_id || typeof doc.enabled !== "boolean" || (doc.input_only !== undefined && typeof doc.input_only !== "boolean") || !Number.isFinite(doc.fps) || doc.fps <= 0 || doc.fps > 24) throw Error("REALITY_NODE_CONFIG_INVALID")
    const coexist = doc.legacy_coexist === true
    if ((doc.legacy_coexist !== undefined && typeof doc.legacy_coexist !== "boolean") || (coexist && doc.conditions.length)) throw Error("REALITY_COEXIST_CONFIG_INVALID")
    const forwardOnly = doc.conditions.length === 0 && (doc.input_only === true || coexist || doc.audio_input?.enabled === true)
    const sameIdentity = this.config && this.node && this.coexist === coexist && this.forwarding === forwardOnly &&
      (forwardOnly ? !coexist || this.held?.owner === "legacy" : this.held?.owner === OWNER) && this.device === device &&
      this.config.node_id === doc.node_id && this.config.session_id === doc.session_id && this.config.lease_id === doc.lease_id
    if (sameIdentity && this.config!.revision === doc.revision) {
      if (JSON.stringify(this.config) !== JSON.stringify(doc)) throw Error("REALITY_CONFIG_REWRITTEN")
      this.retainedInputDeadline = null
      this.approvedAt = this.deps.now(); this.configureAudio(doc, device); return
    }
    if (sameIdentity) {
      // Keep the loaded singleton and node sequence. Only old work is invalidated.
      this.programFrames.clear(); this.programSequences.clear()
      const node = this.node, generation = ++this.generation
      this.audio.stop()
      // A revision changes report authority, not the physical source. Keep an
      // already-authorized capture alive while native scoring/ACK drains, but
      // config=null below prevents old or not-yet-acknowledged reports. Explicit
      // disable/no-input and expired authority still release the camera now.
      const inputDeadline = this.retainedInputDeadline ?? this.approvedAt + 10_000
      const retainInput = this.subscribed && doc.enabled && (doc.conditions.length > 0 || doc.input_only === true) &&
        this.deps.now() < inputDeadline
      if (retainInput) this.retainedInputDeadline = inputDeadline
      else this.releaseInput()
      for (const request of this.requests) request.abort()
      this.config = null; this.staged = null; this.approvedAt = -Infinity; this.lastFrameAt = -Infinity
      const drainStart = this.deps.now()
      this.phase("hot_drain.begin", {next_revision: doc.revision})
      await Promise.allSettled([this.staging, this.inference].filter(Boolean) as Promise<unknown>[])
      this.phase("hot_drain.end", {next_revision: doc.revision, elapsed_ms: this.deps.now() - drainStart, epoch: generation})
      if (!this.started || generation !== this.generation || this.node !== node || device !== this.deps.deviceKey()) return
      await this.applyAndAcknowledge(node, doc, generation, device)
      return
    }
    const draining = this.invalidate({renewSession: false, reason: "identity_changed", preserveLegacy: coexist && this.device === device}), generation = this.generation
    await draining
    if (!this.started || (!this.manager && !forwardOnly) || generation !== this.generation || device !== this.deps.deviceKey()) return
    this.device = device
    if (forwardOnly) {
      // Shared Bus bytes do not need the singleton recognizer. Keep the existing
      // implementation running; only it owns native model work in this mode.
      this.forwarding = true; this.coexist = coexist
      if (coexist && !this.legacyActive) {
        this.held = this.manager?.acquire("legacy") ?? null; this.legacyActive = true
        this.legacy.start()
      }
      const empty = (conditions: unknown[]) => {if (conditions.length) throw Error("REALITY_FORWARDER_CANNOT_RECOGNIZE")}
      const node = new RealtimeNode({nodeId:doc.node_id, sessionId:doc.session_id, processor:{
        describe:async()=>({available:true,implementation:"shared-input-forwarder",inputs:["image/jpeg"],outputs:[],max_conditions:0}),
        validate:empty, configure:async (conditions:unknown[])=>{empty(conditions)},
        evaluate:async (_frame:unknown,conditions:unknown[])=>{empty(conditions);return []}, close:async()=>{},
      }})
      this.node = node
      await this.applyAndAcknowledge(node, doc, generation, device)
      return
    }
    const held = this.manager!.acquire(OWNER); this.held = held
    let status: ReturnType<Layer2Native["status"]> | undefined
    const consumeStage = () => {
      const stage = this.staged; this.staged = null
      if (!stage || stage.generation !== this.generation || this.held !== held) throw Error("REALITY_STAGE_MISSING")
      return stage.id
    }
    const clip = mobileClipProcessor({
      acquire: async () => ({exclusive: true, native: {
        ...held.native,
        // Native availability is stable during this exclusive ownership period.
        status: () => status ??= held.native.status(),
        stageFile: async () => {
          return consumeStage()
        },
      }, release: () => held.release()}),
      resolveFrame: async (frame: {id: string}) => frame.id,
    })
    const processor: typeof clip = {
      ...clip,
      evaluate: async (frame: {id: string}, conditions: any[]) => {
        // Empty input-only observations preserve the node protocol/sequence but
        // make no recognition claim. JPEG bytes already come from the shared Bus.
        if (!conditions.length) {consumeStage(); return []}
        return clip.evaluate(frame, conditions)
      },
    }
    const node = new RealtimeNode({nodeId: doc.node_id, sessionId: doc.session_id, processor})
    this.node = node
    this.phase("describe.begin")
    const capabilities = await node.describe()
    this.phase("describe.end", {available: capabilities.available})
    if (!capabilities.available) throw Error("REALITY_NODE_UNAVAILABLE")
    if (!this.started || generation !== this.generation || this.node !== node || device !== this.deps.deviceKey()) return
    await this.applyAndAcknowledge(node, doc, generation, device)
  }
  private async applyAndAcknowledge(node: any, doc: Config, generation: number, device: string) {
    const applyStart = this.deps.now()
    this.phase("apply.begin", {next_revision: doc.revision, epoch: generation})
    await node.apply(doc)
    this.phase("apply.end", {next_revision: doc.revision, epoch: generation, elapsed_ms: this.deps.now() - applyStart})
    if (!this.started || generation !== this.generation || this.node !== node || device !== this.deps.deviceKey()) return
    const ackStart = this.deps.now()
    this.phase("ack.begin", {next_revision: doc.revision, epoch: generation})
    try {
      await this.request(`${ROOT}/report`, "POST", {lease_id: doc.lease_id, configuration: this.binding(doc), kind: "configured"})
    } catch (error) {
      if (!this.started || generation !== this.generation || this.node !== node || device !== this.deps.deviceKey()) return
      this.phase("ack.failed", {...transportFailure(error), next_revision: doc.revision})
      if ((error as {status?: number})?.status !== 409) throw error
      // Only the Hub can prove that an unchanged visual grant still authorizes
      // this physical source. Generic 409/stale/changed is not that proof.
      if ((error as {code?: string})?.code === "NODE_CONFIG_SUPERSEDED_INPUT_VALID" &&
          this.subscribed && this.retainedInputDeadline !== null && this.deps.now() < this.retainedInputDeadline) {
        this.programFrames.clear(); this.programSequences.clear()
        this.staged = null; this.approvedAt = -Infinity; this.lastFrameAt = -Infinity
        this.audio.stop()
        // Identity only: live() remains false until a fresh configuration is
        // acknowledged. Keep the original deadline, even across more races.
        this.config = doc
        this.refreshRequested = true
        return
      }
      // A newer revision can win while this ACK is in flight. Revoke local
      // authority and drain old work, but keep the client identity. The next
      // normal poll obtains fresh authority; no capture waits on retries here.
      await this.invalidate({renewSession: false, reason: "configured_ack_conflict", preserveLegacy: true})
      return
    }
    this.phase("ack.end", {next_revision: doc.revision, epoch: generation, elapsed_ms: this.deps.now() - ackStart})
    if (!this.started || generation !== this.generation || this.node !== node || device !== this.deps.deviceKey()) return
    this.retainedInputDeadline = null
    this.config = doc; this.approvedAt = this.deps.now()
    if (doc.enabled && (doc.conditions.length || doc.input_only === true)) {
      this.periodMs = Math.max(250, 1000 / Math.min(doc.fps, this.deps.maxFps()))
      this.deps.bus.subscribe({id: OWNER, video: {rule: {interval_ms: this.periodMs}, sourceDriven: this.forwarding && doc.input_only === true && !doc.conditions.length, frame: f => this.frame(f)}})
      this.subscribed = true
    } else this.releaseInput()
    this.configureAudio(doc, device)
    this.deps.log("AIOS_REALITY_NODE_APPLIED", {session: doc.session_id, revision: doc.revision, conditions: doc.conditions.length})
  }
  private configureAudio(doc: Config, device: string) {
    if (doc.enabled && doc.audio_input?.enabled) this.audio.configure({lease: doc.lease_id, clientSession: this.clientSession,
      source: device, account: this.deps.timingScope?.() ?? "", configuration: this.binding(doc)}, doc.audio_input.packet_ms)
    else this.audio.stop()
  }
  private binding(c: Config) {return {node_id: c.node_id, session_id: c.session_id, revision: c.revision}}
  private live(stage?: "tap") {
    return this.started && this.config && this.node && this.subscribed && this.device === this.deps.deviceKey() &&
      this.deps.now() - this.approvedAt < 10_000 && (this.forwarding || this.computeAdmission(stage))
  }
  private computeAdmission(stage?: "tap") {
    const allowed = this.deps.canCompute()
    if (!allowed && stage === "tap") this.blockedTaps++
    if (allowed !== this.computeAllowed) {
      this.computeAllowed = allowed
      // Diagnostics only: no extra admission checks, timers, or awaited work.
      try {this.deps.log("AIOS_REALITY_COMPUTE_ADMISSION", {allowed, blocked_taps: this.blockedTaps,
        at_ms: this.deps.now(), generation: this.generation})} catch {}
      if (allowed) this.blockedTaps = 0
    }
    return allowed
  }
  async tap(uri: string, capturedAt: number): Promise<void> {
    if (this.legacyActive) return this.legacy.tap(uri, capturedAt)
    if (this.forwarding) return
    if (!this.live("tap") || this.staging || this.inference || this.sends.size >= 4 || !this.held || capturedAt - this.lastFrameAt < this.periodMs) return
    const generation = this.generation, native = this.held.native
    const job = (async () => {
      const id = await native.stageFile(uri)
      if (generation === this.generation && this.live()) this.staged = {id, at: capturedAt, generation}
    })()
    this.staging = job
    try {await job} finally {if (this.staging === job) this.staging = null}
  }
  frame(frame: PerceptionFrame): boolean {
    if (!this.live() || this.inference || this.sends.size >= 4 || (!this.forwarding && (!this.staged || this.staged.at !== frame.monotonicMs)) ||
      (this.forwarding && frame.monotonicMs - this.lastFrameAt < this.periodMs) || frame.mimeType !== "image/jpeg") return false
    const node = this.node, config = this.config!, generation = this.generation
    const sequence = ++this.inputSequence
    const input = {id: `phone-${sequence}`, source: this.device!, t_ms: frame.monotonicMs, jpeg: frame.data}
    this.lastFrameAt = frame.monotonicMs
    const start = this.deps.now()
    const timingAccount = this.deps.timingScope?.() ?? ""
    const timingInput = {lease:config.lease_id, session:this.clientSession, source:input.source, id:input.id, at:input.t_ms}
    let finishUpload!: (ok: boolean) => void
    const uploaded = new Promise<boolean>(resolve => {finishUpload=resolve})
    this.programFrames.stage(frame,input.id,uploaded,Math.max(1,...(config.programs?.length ? config.programs.map(programRetentionMs) : [LEGACY_PROGRAM_RETENTION_MS])))
    const job = (async () => {
      const observed = await node.observe(input)
      if (generation !== this.generation || !this.live() || !observed.accepted) {finishUpload(false); return}
      // Host input order survives local node recreation after an ACK conflict.
      // Keep report IDs monotonic within the same server session, without waits.
      const result = {...observed, sequence}
      if (config.conditions.length) this.metrics.scored++
      else this.metrics.inputFrames++
      this.deps.log(config.conditions.length ? "AIOS_REALITY_NODE_SCORED" : "AIOS_REALITY_NODE_INPUT", {id: input.id, revision: config.revision, elapsed_ms: this.deps.now() - start, states: result.reports.map((r: any) => ({id:r.id,state:r.state}))})
      // Map this source's monotonic frame time to the phone wall clock for legacy
      // material metadata. This is not server clock calibration or latency proof.
      const clockBefore = this.deps.now(), wallNow = Date.now(), clockAfter = this.deps.now()
      const clock = {basis: "phone_js_clock_pair", source_now_ms: (clockBefore + clockAfter) / 2,
        wall_now_ms: wallNow, uncertainty_ms: Math.max(1, clockAfter - clockBefore)}
      // Correlate transport completion even after generation invalidation. These
      // timings cover the whole request, not individual network phases; no JPEG
      // copy/serialization or extra await is added to the reporting path.
      const reportStarted = this.deps.now()
      const reportTrace = {frame_id: input.id, sequence, source_generation: generation,
        source_revision: config.revision, jpeg_chars: input.jpeg.length}
      realityTiming.input(timingAccount, timingInput, reportStarted)
      this.phase("report.started", reportTrace)
      const send = this.request(`${ROOT}/report`, "POST", {lease_id: config.lease_id, configuration: this.binding(config), frame: input, result, clock})
      this.sends.add(send)
      void send.then(receipt => {
        const accepted = receipt?.accepted === true && receipt.id === input.id
        if (generation === this.generation && timingAccount === this.deps.timingScope?.()) {
          if (accepted) realityTiming.acknowledged(timingAccount, timingInput, receipt, this.deps.now())
          else realityTiming.failed(timingAccount, timingInput)
        }
        this.phase("report.completed", {...reportTrace, elapsed_ms: this.deps.now() - reportStarted,
          current: generation === this.generation, accepted})
        finishUpload(accepted); this.metrics.submitted++
      }, error => {
        if (generation === this.generation && timingAccount === this.deps.timingScope?.()) realityTiming.failed(timingAccount, timingInput)
        finishUpload(false)
        this.metrics.rejected++; this.deps.error(error)
        this.phase("report.failed", {...transportFailure(error), ...reportTrace,
          elapsed_ms: this.deps.now() - reportStarted, current: generation === this.generation})
        if (generation === this.generation) {
          if ((error as {status?: number})?.status === 409) {
            // Server may have advanced the revision while this report was in flight.
            // Never retry/accept that old report. Refresh authority without unloading
            // the model or resetting client/session identity. A failed GET still
            // takes the normal invalidate path.
            // A rejected report revokes scoring immediately, but is not itself
            // a camera revocation. Preserve only the remaining input approval
            // while GET resolves the new revision; never extend it on conflicts.
            const inputDeadline = this.retainedInputDeadline ?? this.approvedAt + 10_000
            if (this.subscribed && this.deps.now() < inputDeadline) this.retainedInputDeadline = inputDeadline
            else this.releaseInput()
            this.staged = null
            this.approvedAt = -Infinity
            if (this.polling) this.refreshRequested = true
            else void this.poll()
          } else void this.invalidate({reason: "report_failed", preserveLegacy: true}).catch(this.deps.error)
        }
      }).finally(() => this.sends.delete(send))
    })().catch(error => {finishUpload(false); this.deps.error(error)}).finally(() => {if (this.inference === job) this.inference = null})
    this.inference = job; return true
  }
  programReferences(frame: PerceptionFrame, owner: string, stream: string) {
    return this.live() ? this.programFrames.expose(frame,owner,stream,this.config?.programs ?? []) : []
  }
  revokeProgramStream(stream: string) {this.programFrames.revoke(stream)}
  async reportProgram(owner: string, stream: string, payload: Record<string, unknown>, authorize: () => Promise<{experience_slug: string; mount_id: string}>) {
    if(Object.keys(payload).some(k=>!['ref','state','evidence_refs'].includes(k))||typeof payload.state!=='string'||!['match','clear','unknown'].includes(payload.state))throw Error('REALITY_PROGRAM_REPORT_INVALID')
    if(this.programReports>=4)throw Error('REALITY_PROGRAM_REPORT_BUSY')
    const refs=payload.evidence_refs===undefined?[payload.ref]:payload.evidence_refs
    if(!Array.isArray(refs)||!refs.length||refs.length>8||new Set(refs).size!==refs.length||!refs.includes(payload.ref))throw Error('REALITY_PROGRAM_REPORT_INVALID')
    const config=this.config, generation=this.generation
    const evidence=this.programFrames.getMany(refs,owner,stream), event=evidence[refs.indexOf(payload.ref)]
    const check=()=>{
      if(!this.live()||this.config!==config||this.generation!==generation)throw Error('REALITY_PROGRAM_BINDING_EXPIRED')
      const current=this.programFrames.getMany(refs,owner,stream)
      for(let i=0;i<refs.length;i++)if(current[i]!==evidence[i]||evidence[i].program!==event.program)throw Error('REALITY_PROGRAM_BINDING_EXPIRED')
      if(!(config?.programs??[]).includes(event.program))throw Error('REALITY_PROGRAM_BINDING_EXPIRED')
    }
    this.programReports++
    let timer: ReturnType<typeof setTimeout>|undefined
    try {
      check()
      const ready=await Promise.race([Promise.all([event,...evidence].map(g=>g.sample.uploaded)),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('REALITY_PROGRAM_UPLOAD_TIMEOUT')),2500)})])
      if(!ready.every(Boolean))throw Error('REALITY_PROGRAM_UPLOAD_REJECTED')
      const binding=await authorize();check()
      if(binding.experience_slug!==event.program.experience_slug||!binding.mount_id||binding.mount_id!==event.program.mount_id)throw Error('REALITY_PROGRAM_OWNER_MISMATCH')
      const p=event.program,key=p.binding_id,sequence=(this.programSequences.get(key)??0)+1;this.programSequences.set(key,sequence)
      return await this.request(`${ROOT}/program-report`,"POST",{lease_id:config!.lease_id,configuration:this.binding(config!),...binding,
        program_id:p.program_id,binding_id:p.binding_id,subscription:p.subscription,generation:p.generation,sequence,state:payload.state,
        event_frame_id:event.sample.id,evidence_frame_ids:evidence.map(g=>g.sample.id)})
    } finally {if(timer!==undefined)clearTimeout(timer);this.programReports--}
  }
  traceLoadState() {return this.legacyActive ? this.legacy.traceLoadState() : {active: this.subscribed, conditions: this.config?.conditions.length ?? 0}}
  snapshot() {return {mode: this.coexist ? "shared-input-and-legacy" : this.forwarding ? "shared-input-forwarder" : this.legacyActive ? "legacy" : "realtime-node", active: this.subscribed, owner: this.manager?.owner,
    revision: this.config?.revision, inFlight: !!this.inference, deliveries: this.sends.size, ...this.metrics, legacy: this.legacy.snapshot()}}
}
