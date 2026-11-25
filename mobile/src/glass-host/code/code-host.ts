/**
 * CodeRuntimeHost (契约 §3.4, §3.5, §7): runs one code Experience's phone
 * handlers in its background App context.
 *
 * - One serial queue per slug. Tool calls jump ahead of queued events but never
 *   interrupt the running handler; while that handler waits on `agent.ask`, the
 *   agent's own tool calls run nested (otherwise ask → tool would deadlock).
 * - At most once: Hub code events are deduped by event_id (last 1000, persisted);
 *   Reality events by `last_dispatched_seq`, persisted BEFORE the handler runs and
 *   reset when the Hub's `epoch` changes.
 * - Limits: handler 2 s (lifecycle 10 s, tool `timeout_ms`), time spent in Host
 *   calls (Hub, camera) excluded; 120 events/min; a timeout rebuilds the context.
 * - Crashes (timeout, context exit): back off 0 / 5 / 30 s; 3 in 10 min →
 *   `POST health` + unmount, suspended until the user re-enables it.
 * - Logs are batched to `POST B/code/logs`.
 */
import {AiosCodeError, CODE_SDK_VERSION, handlerFor, MANIFEST_HANDLERS, type CodeDispatch, type CodeDone, type CodeReadyRequest, type CodeSessionInfo, type ManifestHandler, type UtteranceReply} from "../../../modules/miniapp/src/experience"
import {MiniappRequestType} from "../../../modules/miniapp/src/protocol"
import {codeAudioTrace, guardianTraceIds} from "../diagnostics/guardian-trace"
import {CodeApi, codeError, type ApiSlot, type CodeCameraPort, type CodeLocalPorts, type PreparedCodeSpeech} from "./code-api"
import {CodeTimers} from "./code-timers"
import {sha256Hex} from "./sha256"
import {codeBase, DEFAULT_LIMITS, type Clock, type CodeConfig, type CodeEvent, type HubRequest, type Json, type Kv, type LogEntry, type MountCode} from "./types"

export interface CodeAppPort {
  /** Launch (or reuse) the App's background context; resolves once it connected. */
  ensure(owner: string): Promise<void>
  /** Kill the context (timeout / crash); the next dispatch relaunches it. */
  restart(owner: string): Promise<void>
  /** Hand one dispatch to the context. False when it is not running or not subscribed. */
  deliver(owner: string, dispatch: CodeDispatch): boolean
}
export interface CodeHostDeps {
  request: HubRequest
  kv: Kv
  clock: Clock
  app: CodeAppPort
  local: CodeLocalPorts
  camera?: (host: CodeRuntimeHost) => CodeCameraPort
  /** DELETE the mount after suspension. */
  unmount(owner: string, reason: "suspended"): Promise<void>
  /** The signed-in phone account id, used for `user_ref` when the Hub does not send one. */
  userId?(): string | null
  report(error: unknown): void
}

type Job = {kind: "event" | "tool"; event: CodeEvent; ack?: {phase: string; to_version: string}; done?: () => void}
type Running = {
  job: Job
  dispatchId: string
  nestedInAsk: boolean
  budget: number
  startedAt: number
  timer?: unknown
  calls: number
  settle(result: CodeDone | "timeout" | "gone"): void
}
type Ready = CodeSessionInfo & {handlers: string[]}

export class CodeSlot implements ApiSlot {
  mount: MountCode | null = null
  queue: Job[] = []
  active: Running[] = []
  materialCalls = new Map<string, {mountId: string; installation: string; wireInstallation: string; runId: string | null; revision: number}>()
  realityRunId: string | null = null
  ready: Ready | null = null
  readyWaiters: Array<(ok: boolean) => void> = []
  crashes: number[] = []
  events: number[] = []
  notBefore = 0
  pumping = false
  askInFlight = 0
  failed: string | null = null
  wakeTimer?: unknown
  /** The Host itself is stopping the context (unmount, lease loss): its exit is not a crash. */
  expectedStopUntil = 0
  constructor(readonly owner: string, readonly slug: string, public config: CodeConfig) {}
  current() {
    const top = this.active.at(-1)
    const diagnostic = (top?.job.event as (CodeEvent & {diagnostic?: {source_event_id?: unknown}}) | undefined)?.diagnostic
    const sourceId = typeof diagnostic?.source_event_id === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(diagnostic.source_event_id) ? diagnostic.source_event_id : top?.job.event.event_id
    return top ? {kind: top.job.kind, type: top.job.event.type, nestedInAsk: top.nestedInAsk, eventId: guardianTraceIds(diagnostic).length ? sourceId : undefined} : null
  }
}

const SEEN_LIMIT = 1000
const CRASH_WINDOW_MS = 10 * 60_000
const BACKOFF_MS = [0, 5000, 30_000]
const READY_TIMEOUT_MS = 10_000
const LOG_FLUSH_MS = 5000
const LOG_BATCH = 200
const LOG_BYTES = 256 * 1024
const LOG_KEEP = 1000
const ADJUSTED_EVENT_TYPES = new Set(["lifecycle", "mount"])
const cursorKey = (slug: string) => `aios.code.cursor.v1:${slug}`
const seenKey = (slug: string) => `aios.code.seen.v1:${slug}`
const suspendedKey = (slug: string) => `aios.code.suspended.v1:${slug}`
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const localId = () => "cevp_" + Array.from({length: 22}, () => BASE62[Math.floor(Math.random() * 62)]).join("")
const manifestName = (job: Job): ManifestHandler | null => {
  if (job.kind === "tool") return "tool"
  const fn = handlerFor(job.event)
  return fn ? (Object.keys(MANIFEST_HANDLERS) as ManifestHandler[]).find(name => MANIFEST_HANDLERS[name] === fn) ?? null : null
}

export class CodeRuntimeHost {
  readonly api: CodeApi
  readonly timers: CodeTimers
  private slots = new Map<string, CodeSlot>()
  private seen = new Map<string, string[]>()
  private logs = new Map<string, LogEntry[]>()
  private logTimer?: unknown
  private hubOffset = 0
  private dispatchCounter = 0
  private preparedSpeech = new Map<string, {
    slug: string; owner: string; slot: CodeSlot; user: string | null | undefined; config: string
    text: string; audioUrl?: string; ready: Promise<PreparedCodeSpeech>; timer?: unknown; cancelled: boolean; committing: boolean
  }>()
  private speechKey(slug: string, ref: string) {return JSON.stringify([slug, ref])}
  private cancelPreparedSpeech(key: string) {
    const item = this.preparedSpeech.get(key)
    if (!item) return
    item.cancelled = true
    this.preparedSpeech.delete(key)
    if (item.timer !== undefined) this.deps.clock.clearTimeout(item.timer)
    void item.ready.then(audio => audio.cleanup(), () => {}).catch(this.deps.report)
  }
  private clearPreparedSpeech(slug?: string) {
    for (const [key, item] of this.preparedSpeech) if (!slug || item.slug === slug) this.cancelPreparedSpeech(key)
  }

  constructor(private readonly deps: CodeHostDeps) {
    this.timers = new CodeTimers({
      request: deps.request, clock: deps.clock, now: () => this.now(),
      deliver: (slot, event) => this.enqueue(slot as CodeSlot, {kind: "event", event}),
      log: (slot, level, msg, fields) => this.log(slot as CodeSlot, {level, kind: "api", msg, ...(fields ? {fields: fields as Json} : {})}),
    })
    const camera = deps.camera?.(this)
    this.api = new CodeApi({
      request: deps.request, now: () => this.now(), timers: this.timers, local: deps.local, ...(camera ? {camera} : {}),
      log: (slot, entry) => this.log(slot as CodeSlot, entry),
      askStarted: slot => void this.pump(slot as CodeSlot),
      report: deps.report,
    })
  }

  /** Hub-corrected epoch ms (`X-AIOS-Now`). */
  now() {return this.deps.clock.now() + this.hubOffset}
  hubNow(serverMs: number) {if (Number.isFinite(serverMs)) this.hubOffset = serverMs - this.deps.clock.now()}
  slot(owner: string) {return this.slots.get(owner) ?? null}
  slotBySlug(slug: string) {return [...this.slots.values()].find(s => s.slug === slug) ?? null}
  isSuspended(slug: string) {return this.deps.kv.get(suspendedKey(slug)) === true}

  // ------------------------------------------------------------------ lifecycle

  /** A verified installed code Experience (from `experience-config`). */
  register(owner: string, slug: string, config: CodeConfig) {
    const existing = this.slots.get(owner)
    if (existing && existing.slug === slug) {
      if (JSON.stringify(existing.config) !== JSON.stringify(config)) this.clearPreparedSpeech(slug)
      existing.config = config; return existing
    }
    if (existing) this.forget(owner)
    const slot = new CodeSlot(owner, slug, config)
    this.slots.set(owner, slot)
    return slot
  }
  /** Account-authenticated enabled library entries; no phone bundle or App mount is needed for audio delivery. */
  reconcileServerOutputs(entries: Array<{slug: string; config: CodeConfig}>) {
    const next = new Set<string>()
    for (const {slug, config} of entries) {
      if (!config.server || config.phone) continue
      const owner = `server-code:${slug}`
      next.add(owner)
      this.register(owner, slug, config)
    }
    for (const [owner] of this.slots) {
      if (owner.startsWith("server-code:") && !next.has(owner)) this.forget(owner, {disabled: true})
    }
  }

  /** Uninstalled, disabled or re-bound: local state goes; a later enable clears suspension. */
  forget(owner: string, options: {disabled?: boolean} = {}) {
    const slot = this.slots.get(owner)
    if (!slot) return
    if (options.disabled) this.deps.kv.delete(suspendedKey(slot.slug))
    this.clearPreparedSpeech(slot.slug)
    this.timers.clear(owner)
    for (const running of [...slot.active]) running.settle("gone")
    for (const job of slot.queue.splice(0)) job.done?.()
    if (slot.wakeTimer !== undefined) this.deps.clock.clearTimeout(slot.wakeTimer)
    this.slots.delete(owner)
  }
  /** User re-enabled the product after a suspension (契约 §7 step 6). */
  clearSuspension(slug: string) {this.deps.kv.delete(suspendedKey(slug))}

  /** `PUT B/mount` succeeded: reconcile timers, then pending lifecycle, then onMount (§3.6 step 2). */
  mounted(owner: string, code: MountCode, reason: "enabled" | "lease" | "upgrade" = "enabled") {
    const slot = this.slots.get(owner)
    if (!slot) return
    if (slot.mount?.mount_id !== code.mount_id || slot.mount?.installation !== code.installation) slot.materialCalls.clear()
    slot.mount = code
    this.timers.reconcile(slot, code.timers ?? [])
    // `installation` is an opaque install id (Hub fixture code_events.json); the ack and the
    // lifecycle data carry the package version, which is what the Hub records acks against.
    const version = slot.config.phone?.version ?? ""
    for (const pending of code.pending_lifecycle ?? []) {
      const [phase, from] = pending.split(":")
      if (!["install", "upgrade", "uninstall"].includes(phase)) continue
      this.enqueue(slot, {kind: "event", event: this.localEvent(slot, "lifecycle", {phase, ...(from ? {from_version: from} : {}), to_version: version}),
        ack: {phase, to_version: version}})
    }
    this.enqueue(slot, {kind: "event", event: this.localEvent(slot, "mount", {reason, mount_id: code.mount_id})})
  }
  /**
   * Before `DELETE B/mount`: onUnmount runs (if the App is up) while the mount
   * is still valid; resolves when it finished or after 3 s. Phone timers keep
   * their Hub ledger (fallback applies).
   */
  unmounted(owner: string, reason: "disabled" | "lease_lost" | "suspended"): Promise<void> {
    const slot = this.slots.get(owner)
    if (!slot || !slot.mount) return Promise.resolve()
    const mount = slot.mount
    slot.materialCalls.clear()
    this.clearPreparedSpeech(slot.slug)
    this.timers.clear(owner)
    // Tools queued for this mount can no longer report; the Hub fails them itself.
    for (const job of slot.queue.filter(j => j.kind === "tool")) job.done?.()
    slot.queue = slot.queue.filter(job => job.kind !== "tool")
    const clear = () => {
      if (slot.mount === mount) slot.mount = null
      this.flushLogs(slot.slug)
    }
    if (!slot.ready || this.isSuspended(slot.slug)) {clear(); return Promise.resolve()}
    return new Promise<void>(resolve => {
      let finished = false
      const finish = () => {if (finished) return; finished = true; this.deps.clock.clearTimeout(timer); clear(); resolve()}
      const timer = this.deps.clock.setTimeout(finish, 3000)
      this.enqueue(slot, {kind: "event", event: this.localEvent(slot, "mount", {reason, mount_id: mount.mount_id}), done: finish})
    })
  }
  /** The Host is about to stop this App's context on purpose. */
  stopping(owner: string) {
    const slot = this.slots.get(owner)
    if (slot) slot.expectedStopUntil = this.deps.clock.now() + 5000
  }
  /** The App's context went away (stop, crash, reload). */
  appGone(owner: string) {
    const slot = this.slots.get(owner)
    if (!slot) return
    slot.ready = null
    slot.materialCalls.clear()
    for (const waiter of slot.readyWaiters.splice(0)) waiter(false)
    for (const running of [...slot.active]) running.settle("gone")
  }

  // ------------------------------------------------------------------ inputs

  /** `type:"code"` events from the events long poll (tool, timer, peer, lifecycle, output). */
  hubCodeEvent(slug: string, event: CodeEvent) {
    if (!event || typeof event.event_id !== "string" || typeof event.type !== "string") return
    if (!this.firstSight(slug, event.event_id)) return
    const slot = this.slotBySlug(slug)
    if (event.type === "output") {void this.playPushedOutput(slot, slug, event).catch(this.deps.report); return}
    if (!slot) return
    if (event.type === "tool") this.enqueue(slot, {kind: "tool", event})
    else this.enqueue(slot, {kind: "event", event})
  }
  supportsMaterials(owner: string): boolean {
    const slot = this.slots.get(owner)
    return !!slot?.mount && slot.ready?.handlers.includes("materials") === true && !this.isSuspended(slot.slug)
  }
  /** Reality events for a code Experience (wake / event / segment / utterance), with their Hub sequence. */
  realityEvent(owner: string, raw: Record<string, unknown>, epoch: string) {
    const slot = this.slots.get(owner)
    const sequence = Number(raw.sequence)
    if (!slot || !Number.isSafeInteger(sequence)) return {accepted: false, reason: "invalid_owner_or_sequence"}
    const cursor = this.deps.kv.get<{epoch: string; seq: number}>(cursorKey(slot.slug))
    if (cursor && cursor.epoch === epoch && sequence <= cursor.seq) return
    const event = this.fromReality(slot, raw)
    if (!event) return {accepted: false, reason: "unsupported_or_stale_materials"}
    // Persist first: a crash between here and the handler loses the event, never repeats it.
    this.deps.kv.set(cursorKey(slot.slug), {epoch, seq: sequence})
    this.enqueue(slot, {kind: "event", event})
    return {accepted: true}
  }
  /** Hub process restarted: every cursor starts over. */
  epochChanged() {
    this.clearPreparedSpeech()
    for (const slot of this.slots.values()) {slot.materialCalls.clear(); this.deps.kv.delete(cursorKey(slot.slug))}
  }
  /** Requests from the App context (AIOS_CODE_*). */
  async appRequest(owner: string, payload: Record<string, unknown>): Promise<unknown> {
    const slot = this.slots.get(owner)
    if (!slot) throw new AiosCodeError("NOT_A_CODE_EXPERIENCE", "This App is not an installed code Experience")
    switch (payload.type) {
      case MiniappRequestType.AIOS_CODE_READY: return this.ready(slot, payload as unknown as CodeReadyRequest)
      case MiniappRequestType.AIOS_CODE_DONE: {
        const done = payload as unknown as CodeDone
        slot.active.find(r => r.dispatchId === done.dispatch_id)?.settle(done)
        return {ok: true}
      }
      case MiniappRequestType.AIOS_CODE_LOCAL_EVENT: {
        const raw = payload.event as {type?: unknown; data?: Record<string, unknown>} | undefined
        if (raw?.type !== "button" || !raw.data) throw new AiosCodeError("INVALID_ARGUMENT", "only button events are phone-local", false, {field: "event"})
        const d = raw.data
        const action = ["press", "long_press", "double_press"].includes(String(d.action)) ? d.action : "press"
        const source = ["temple", "ui", "action"].includes(String(d.source)) ? d.source : "ui"
        const at = this.now()
        this.enqueue(slot, {kind: "event", event: this.localEvent(slot, "button", {source, button_id: String(d.button_id ?? "main").slice(0, 80), action,
          press_id: `prs_${at.toString(36)}_${Math.random().toString(36).slice(2, 8)}`, at_ms: at} as Json)})
        return {ok: true}
      }
      case MiniappRequestType.AIOS_CODE_CALL: {
        const running = slot.active.at(-1)
        this.pause(slot, running)
        try {return await this.api.call(slot, String(payload.api ?? ""), payload.args)} finally {this.resume(slot, running)}
      }
    }
    throw new AiosCodeError("INVALID_ARGUMENT", `unknown code request ${String(payload.type)}`)
  }

  // ------------------------------------------------------------------ queue

  private enqueue(slot: CodeSlot, job: Job) {
    if (this.isSuspended(slot.slug)) {job.done?.(); return}
    if (job.kind === "event" && !ADJUSTED_EVENT_TYPES.has(job.event.type)) {
      const limit = Math.min(slot.mount?.limits?.events_per_min ?? DEFAULT_LIMITS.events_per_min, slot.config.limits?.events_per_min ?? Infinity)
      const now = this.deps.clock.now()
      slot.events = slot.events.filter(t => now - t < 60_000)
      if (slot.events.length >= limit) {
        this.log(slot, {level: "warn", kind: "quota", msg: `events_per_min ${limit} exceeded; ${job.event.type} dropped`, event_id: job.event.event_id})
        job.done?.()
        return
      }
      slot.events.push(now)
    }
    if (job.kind === "tool") {
      const index = slot.queue.findIndex(j => j.kind !== "tool")
      slot.queue.splice(index < 0 ? slot.queue.length : index, 0, job)
    } else slot.queue.push(job)
    void this.pump(slot)
  }
  private async pump(slot: CodeSlot): Promise<void> {
    // Nested: the running handler waits on agent.ask → run the agent's tool calls now.
    const top = slot.active.at(-1)
    if (top && slot.askInFlight > 0 && slot.queue[0]?.kind === "tool" && !top.nestedInAsk) {
      const job = slot.queue.shift()!
      void this.execute(slot, job, true).finally(() => void this.pump(slot))
      return
    }
    if (slot.pumping || slot.active.length) return
    slot.pumping = true
    try {
      while (slot.queue.length && this.slots.get(slot.owner) === slot && !this.isSuspended(slot.slug)) {
        const wait = slot.notBefore - this.deps.clock.now()
        if (wait > 0) {
          if (slot.wakeTimer === undefined) slot.wakeTimer = this.deps.clock.setTimeout(() => {slot.wakeTimer = undefined; void this.pump(slot)}, wait)
          return
        }
        await this.execute(slot, slot.queue.shift()!, false)
      }
    } finally {slot.pumping = false}
  }

  private async execute(slot: CodeSlot, job: Job, nested: boolean) {
    try {await this.run(slot, job, nested)} finally {job.done?.()}
  }
  private async run(slot: CodeSlot, job: Job, nested: boolean) {
    const name = manifestName(job)
    if (job.event.type === "materials") {
      const data = job.event.data as {call_id?: string; material_revision?: number; run_id?: string | null}
      const call = slot.materialCalls.get(data.call_id ?? "")
      if (!this.supportsMaterials(slot.owner) || !call || call.mountId !== slot.mount?.mount_id || call.installation !== slot.mount?.installation || call.runId !== slot.realityRunId || data.run_id !== call.runId || !Number.isSafeInteger(data.material_revision) || Number(data.material_revision) <= call.revision) {
        this.log(slot, {level: "warn", kind: "event.failed", msg: "materials: unsupported or retired invocation", event_id: job.event.event_id})
        return
      }
      call.revision = Number(data.material_revision)
    }
    try {
      if (slot.failed) throw new AiosCodeError(slot.failed, "This Experience failed to load")
      await this.ensureReady(slot)
    } catch (error) {
      const e = codeError(error)
      this.log(slot, {level: "error", kind: "event.failed", msg: `${job.event.type}: ${e.code}`, event_id: job.event.event_id})
      if (job.kind === "tool") await this.toolResult(slot, job, {ok: false, error: {code: "CODE_RUNTIME_UNAVAILABLE", message: e.message}})
      await this.ack(slot, job)
      return
    }
    if (job.kind === "event" && (!name || !slot.ready!.handlers.includes(name))) {await this.ack(slot, job); return}
    const budget = this.budget(slot, job)
    const outcome = await new Promise<CodeDone | "timeout" | "gone">(resolve => {
      const running: Running = {
        job, dispatchId: `dsp_${++this.dispatchCounter}`, nestedInAsk: nested, budget, startedAt: this.deps.clock.now(), calls: 0,
        settle: result => {
          if (!slot.active.includes(running)) return
          slot.active.splice(slot.active.indexOf(running), 1)
          if (running.timer !== undefined) this.deps.clock.clearTimeout(running.timer)
          resolve(result)
        },
      }
      slot.active.push(running)
      this.arm(running)
      const {diagnostic: _hostDiagnostic, ...developerEvent} = job.event as CodeEvent & {diagnostic?: unknown}
      const dispatch = {dispatch_id: running.dispatchId, kind: job.kind, event: developerEvent, now_offset_ms: this.hubOffset} as CodeDispatch
      if (!this.deps.app.deliver(slot.owner, dispatch)) running.settle("gone")
    })
    await this.finish(slot, job, outcome)
  }
  private budget(slot: CodeSlot, job: Job) {
    if (job.kind === "tool") {
      const tool = slot.config.tools?.find(t => t.name === (job.event.data as {tool?: string})?.tool)
      const ms = Math.min(tool?.timeout_ms ?? slot.mount?.limits?.tool_ms ?? DEFAULT_LIMITS.tool_ms, DEFAULT_LIMITS.tool_max_ms)
      const deadline = Number((job.event.data as {deadline_ms?: number})?.deadline_ms)
      return Number.isFinite(deadline) && deadline > 0 ? Math.max(1, Math.min(ms, deadline - this.now())) : ms
    }
    if (job.event.type === "lifecycle") return DEFAULT_LIMITS.lifecycle_ms
    return Math.min(slot.config.limits?.handler_ms ?? DEFAULT_LIMITS.handler_ms, slot.mount?.limits?.handler_ms ?? DEFAULT_LIMITS.handler_ms)
  }
  private arm(running: Running) {
    running.startedAt = this.deps.clock.now()
    running.timer = this.deps.clock.setTimeout(() => running.settle("timeout"), Math.max(0, running.budget))
  }
  /** Host calls (Hub, camera) do not count against the handler's wall clock (§7). */
  private pause(_slot: CodeSlot, running: Running | undefined) {
    if (!running || running.calls++ > 0) return
    if (running.timer !== undefined) this.deps.clock.clearTimeout(running.timer)
    running.timer = undefined
    running.budget -= this.deps.clock.now() - running.startedAt
  }
  private resume(slot: CodeSlot, running: Running | undefined) {
    if (!running || --running.calls > 0 || !slot.active.includes(running)) return
    this.arm(running)
  }

  private async finish(slot: CodeSlot, job: Job, outcome: CodeDone | "timeout" | "gone") {
    const eventId = job.event.event_id
    if (outcome === "timeout") {
      this.log(slot, {level: "error", kind: "timeout", msg: `${job.kind === "tool" ? "tool" : job.event.type} handler timed out`, event_id: eventId})
      if (job.kind === "tool") await this.toolResult(slot, job, {ok: false, error: {code: "CODE_TOOL_TIMEOUT", message: "tool handler timed out"}})
      await this.ack(slot, job)
      await this.crash(slot, "timeout", `${job.event.type} timed out`, true)
      return
    }
    if (outcome === "gone") {
      if (this.deps.clock.now() > slot.expectedStopUntil) this.log(slot, {level: "error", kind: "crash", msg: "the App context exited during a handler", event_id: eventId})
      if (job.kind === "tool") await this.toolResult(slot, job, {ok: false, error: {code: "CODE_RUNTIME_UNAVAILABLE", message: "the App context exited"}})
      await this.ack(slot, job)
      if (this.slots.get(slot.owner) === slot && this.deps.clock.now() > slot.expectedStopUntil) await this.crash(slot, "exit", "context exited", false)
      return
    }
    if (!outcome.ok) this.log(slot, {level: "error", kind: "event.failed", msg: `${outcome.error.code}: ${outcome.error.message}`.slice(0, 2000), event_id: eventId})
    if (job.kind === "tool") await this.toolResult(slot, job, outcome.ok ? {ok: true, result: outcome.result ?? null} : {ok: false, error: outcome.error})
    else if (outcome.ok && job.event.type === "utterance") {
      const reply = outcome.result as UtteranceReply | undefined
      if (reply && typeof reply.reply === "string" && reply.reply.trim())
        await this.api.reply(slot, reply.reply, typeof reply.await_answer_ms === "number" ? reply.await_answer_ms : undefined)
          .catch(error => this.log(slot, {level: "warn", kind: "api", msg: `utterance reply: ${codeError(error).code}`, event_id: eventId}))
    }
    await this.ack(slot, job)
  }

  private async toolResult(slot: CodeSlot, job: Job, result: {ok: true; result: unknown} | {ok: false; error: {code: string; message: string}}) {
    const callId = (job.event.data as {call_id?: string})?.call_id
    if (!slot.mount || !callId) return
    const body = result.ok ? {ok: true, result: result.result} : {ok: false, error: {code: result.error.code.slice(0, 80), message: result.error.message.slice(0, 2000)}}
    try {await this.deps.request(`${codeBase(slot.slug)}/code/tool-results`, "POST", {mount_id: slot.mount.mount_id, call_id: callId, ...body})} catch (error) {
      const e = codeError(error)
      // CODE_TOOL_CALL_CLOSED: the kernel already timed out; the result is dropped by design.
      this.log(slot, {level: e.code === "CODE_TOOL_CALL_CLOSED" ? "info" : "warn", kind: "api", msg: `tool-results: ${e.code}`, event_id: job.event.event_id})
    }
  }
  private async ack(slot: CodeSlot, job: Job) {
    if (!job.ack || !slot.mount) return
    try {await this.deps.request(`${codeBase(slot.slug)}/code/lifecycle/ack`, "POST", {mount_id: slot.mount.mount_id, ...job.ack})} catch (error) {
      this.log(slot, {level: "warn", kind: "api", msg: `lifecycle ack: ${codeError(error).code}`})
    }
  }

  private async crash(slot: CodeSlot, kind: "timeout" | "exit", message: string, restart: boolean) {
    const now = this.deps.clock.now()
    slot.crashes = [...slot.crashes.filter(t => now - t < CRASH_WINDOW_MS), now]
    slot.ready = null
    if (restart) await this.deps.app.restart(slot.owner).catch(this.deps.report)
    if (slot.crashes.length >= 3) {await this.suspend(slot, `${kind}: ${message}`); return}
    slot.notBefore = now + BACKOFF_MS[Math.min(slot.crashes.length - 1, BACKOFF_MS.length - 1)]
  }
  private async suspend(slot: CodeSlot, reason: string) {
    this.deps.kv.set(suspendedKey(slot.slug), true)
    for (const job of slot.queue.splice(0)) job.done?.()
    this.log(slot, {level: "error", kind: "crash", msg: `suspended after ${slot.crashes.length} crashes in 10 minutes: ${reason}`})
    const mount = slot.mount
    if (mount) {
      await this.deps.request(`${codeBase(slot.slug)}/code/health`, "POST", {mount_id: mount.mount_id, state: "suspended", reason: reason.slice(0, 200),
        crashes: slot.crashes.slice(-20).map(at => ({at_ms: at + this.hubOffset, kind: "crash", message: reason.slice(0, 2000)}))}).catch(this.deps.report)
    }
    this.flushLogs(slot.slug)
    await this.deps.unmount(slot.owner, "suspended").catch(this.deps.report)
    slot.mount = null
    this.timers.clear(slot.owner)
  }

  // ------------------------------------------------------------------ App readiness

  private async ensureReady(slot: CodeSlot) {
    if (slot.ready) return
    const waiting = new Promise<boolean>(resolve => {
      const timer = this.deps.clock.setTimeout(() => {slot.readyWaiters = slot.readyWaiters.filter(w => w !== done); resolve(false)}, READY_TIMEOUT_MS)
      const done = (ok: boolean) => {this.deps.clock.clearTimeout(timer); resolve(ok)}
      slot.readyWaiters.push(done)
    })
    await this.deps.app.ensure(slot.owner)
    if (slot.ready) return
    if (!(await waiting) || !slot.ready) throw new AiosCodeError(slot.failed ?? "CODE_RUNTIME_UNAVAILABLE", "The App did not register its Experience handlers")
  }
  private ready(slot: CodeSlot, request: CodeReadyRequest): CodeSessionInfo {
    const exported = Array.isArray(request.handlers) ? request.handlers.map(String) : []
    const declared = slot.config.phone?.handlers ?? []
    const missing = declared.filter(h => !exported.includes(h))
    const extra = exported.filter(h => !declared.includes(h))
    if (extra.length) this.log(slot, {level: "warn", kind: "api", msg: `exported but not declared (ignored): ${extra.join(", ")}`})
    if (missing.length) {
      slot.failed = "CODE_HANDLER_MISSING"
      this.log(slot, {level: "error", kind: "crash", msg: `CODE_HANDLER_MISSING: ${missing.join(", ")}`})
      for (const waiter of slot.readyWaiters.splice(0)) waiter(false)
      throw new AiosCodeError("CODE_HANDLER_MISSING", `declared but not exported: ${missing.join(", ")}`)
    }
    if (typeof request.sdk === "string" && request.sdk.split(".")[0] === "0" && request.sdk.split(".")[1] !== CODE_SDK_VERSION.split(".")[1])
      this.log(slot, {level: "warn", kind: "api", msg: `bundle SDK ${request.sdk}, Host ${CODE_SDK_VERSION}`})
    const info: Ready = {
      slug: slot.slug, version: slot.config.phone?.version ?? "", runtime: "phone",
      user_ref: slot.mount?.user_ref ?? sha256Hex(`${this.deps.userId?.() ?? ""}${slot.slug}`).slice(0, 24),
      capabilities: [...slot.config.capabilities], now_offset_ms: this.hubOffset, handlers: declared.filter(h => exported.includes(h)),
    }
    slot.ready = info
    slot.failed = null
    for (const waiter of slot.readyWaiters.splice(0)) waiter(true)
    const {handlers: _handlers, ...publicInfo} = info
    return publicInfo
  }

  // ------------------------------------------------------------------ helpers

  private localEvent(slot: CodeSlot, type: CodeEvent["type"], data: Json): CodeEvent {
    return {event_id: localId(), type, seq: 0, at_ms: this.now(), runtime: "phone", installation: slot.mount?.installation ?? slot.config.phone?.version ?? "", data}
  }
  private fromReality(slot: CodeSlot, raw: Record<string, unknown>): CodeEvent | null {
    const base = {event_id: `cevr_${String(raw.sequence)}_${slot.slug}`.slice(0, 80), seq: Number(raw.sequence), at_ms: this.now(), runtime: "phone" as const,
      installation: slot.mount?.installation ?? slot.config.phone?.version ?? "",
      ...(guardianTraceIds(raw.diagnostic).length ? {diagnostic: raw.diagnostic} : {})}
    const runId = typeof raw.run_id === "string" ? raw.run_id : null
    // An already-mounted phone receives the source event inside the observation
    // segment. Normalize it before both handler delivery and supplement binding.
    const nested = raw.type === "segment" && raw.segment && typeof raw.segment === "object"
      ? (raw.segment as Record<string, unknown>).event : undefined
    const event = (raw.event ?? nested) as Record<string, unknown> | undefined
    const packet = event?.rr_delivery as Record<string, unknown> | undefined
    if (packet?.phase === "supplement") {
      const call = typeof packet.call_id === "string" ? slot.materialCalls.get(packet.call_id) : undefined
      if (!this.supportsMaterials(slot.owner) || !call || packet.experience !== slot.slug || call.mountId !== slot.mount?.mount_id || call.installation !== slot.mount?.installation || call.wireInstallation !== JSON.stringify(raw.installation ?? null) || call.runId !== runId || runId !== slot.realityRunId || !Number.isSafeInteger(packet.material_revision) || Number(packet.material_revision) <= call.revision || !packet.context || typeof packet.context !== "object") {
        this.log(slot, {level: "warn", kind: "event.failed", msg: "materials: unsupported handler or stale call/mount/run/revision", event_id: base.event_id})
        return null
      }
      return {...base, type: "materials", data: {call_id: String(packet.call_id), material_revision: Number(packet.material_revision), subscription_id: String(event?.subscription_id ?? ""), run_id: runId, context: packet.context as Json}}
    }
    if (runId !== slot.realityRunId) {slot.materialCalls.clear(); slot.realityRunId = runId}
    if (packet && typeof packet.event_id === "string" && packet.experience === slot.slug && slot.mount) {
      slot.materialCalls.set(packet.event_id, {mountId: slot.mount.mount_id, installation: slot.mount.installation, wireInstallation: JSON.stringify(raw.installation ?? null), runId, revision: 0})
      while (slot.materialCalls.size > 128) slot.materialCalls.delete(slot.materialCalls.keys().next().value!)
    }
    switch (raw.type) {
      case "wake": case "event":
        if (raw.segment !== undefined) return {...base, type: "segment", data: {subscription_id: typeof event?.subscription_id === "string" ? event.subscription_id : null, run_id: runId, wake: raw.type === "wake", segment: raw.segment as Json, ...(event ? {event: event as Json} : {})}}
        if (!event) return null
        return {...base, type: "signal", data: {subscription_id: String(event.subscription_id ?? ""), run_id: runId, wake: raw.type === "wake", event: event as Json}}
      case "segment": return {...base, type: "segment", data: {subscription_id: typeof event?.subscription_id === "string" ? event.subscription_id : null, run_id: runId, wake: false, segment: raw.segment as Json, ...(event ? {event: event as Json} : {})}}
      case "utterance": {
        const u = raw.utterance as Record<string, unknown> | undefined
        if (!u || typeof u.text !== "string") return null
        return {...base, type: "utterance", data: {text: u.text, rule: Number(u.rule ?? 0), reply_window_ms: Number(u.reply_window_ms ?? 0),
          started_at_ms: typeof u.started_at_ms === "number" ? u.started_at_ms : null, ended_at_ms: typeof u.ended_at_ms === "number" ? u.ended_at_ms : null}}
      }
    }
    return null
  }
  /** At most once per event_id: the last 1000 per slug survive restarts. */
  private firstSight(slug: string, eventId: string) {
    let seen = this.seen.get(slug)
    if (!seen) {seen = this.deps.kv.get<string[]>(seenKey(slug)) ?? []; this.seen.set(slug, seen)}
    if (seen.includes(eventId)) return false
    seen.push(eventId)
    if (seen.length > SEEN_LIMIT) seen.splice(0, seen.length - SEEN_LIMIT)
    this.deps.kv.set(seenKey(slug), seen)
    return true
  }
  /** A server-side `output.speak` pushed to this phone (§5.4 phone_push): play, then acknowledge. */
  private async playPushedOutput(slot: CodeSlot | null, slug: string, event: CodeEvent) {
    const data = (event.data ?? {}) as {output_ref?: string; kind?: string; text?: string; title?: string; open?: string; preparation_ref?: string; ttl_ms?: number; audio_url?: string}
    const ref = data.preparation_ref
    const key = typeof ref === "string" ? this.speechKey(slug, ref) : ""
    if (data.kind === "cancel_prepared") {if (key) this.cancelPreparedSpeech(key); return}
    if (data.kind === "prepare_speech") {
      const receipt = (state: "prepared" | "discarded", reason?: string) => this.deps.request(
        `${codeBase(slug)}/code/preparations/${encodeURIComponent(ref!)}/receipt`, "POST", {state, ...(reason ? {reason} : {})})
      if (!key || !/^[A-Za-z0-9_-]{1,160}$/.test(ref!) || !slot || !slot.config.capabilities.includes("output.speak") ||
          (this.deps.userId && !this.deps.userId()) || typeof data.text !== "string" || data.text.length > 10000 || (data.audio_url !== undefined && typeof data.audio_url !== "string") || !this.deps.local.prepareSpeech) return
      // An installed account-bound slot is mandatory; nothing is launched or delivered to developer code.
      if (this.preparedSpeech.has(key)) return
      if (this.preparedSpeech.size >= 4) {await receipt("discarded", "capacity"); return}
      const item = {slug, owner: slot.owner, slot, user: this.deps.userId?.(), config: JSON.stringify(slot.config),
        text: data.text, audioUrl: data.audio_url,
        ready: this.deps.local.prepareSpeech(slot.owner, data.text, data.audio_url), cancelled: false, committing: false, timer: undefined as unknown}
      this.preparedSpeech.set(key, item)
      const ttl = Math.min(15000, Math.max(1, Number.isFinite(data.ttl_ms) ? data.ttl_ms! : 15000))
      item.timer = this.deps.clock.setTimeout(() => this.cancelPreparedSpeech(key), ttl)
      try {await item.ready}
      catch {
        this.cancelPreparedSpeech(key)
        await receipt("discarded", "synthesis_failed").catch(this.deps.report)
        return
      }
      if (!item.cancelled && this.slots.get(item.owner) === slot && item.user === this.deps.userId?.())
        await receipt("prepared").catch(this.deps.report)
      else {
        this.cancelPreparedSpeech(key)
        if (item.user === this.deps.userId?.()) await receipt("discarded", "cancelled").catch(this.deps.report)
      }
      return
    }
    if (typeof data.output_ref !== "string" || typeof data.text !== "string") return
    const trace = codeAudioTrace(slug, data.output_ref, (event as CodeEvent & {diagnostic?: unknown}).diagnostic)
    try {if (trace) this.deps.local.trace?.(trace)} catch { /* Diagnostic only. */ }
    let state: string
    if (data.kind === "play_prepared") {
      const item = key ? this.preparedSpeech.get(key) : undefined
      if (!item || item.cancelled || item.committing || item.slot !== slot || item.user !== this.deps.userId?.() ||
          item.config !== JSON.stringify(slot?.config) || item.text !== data.text) state = "discarded"
      else {
        // Keep the entry alive while synthesis finishes so cancel/expiry can still invalidate it.
        item.committing = true
        try {
          try {if (trace) this.deps.local.speechStage?.(trace, "prepared_commit_wait_started")} catch { /* Diagnostic only. */ }
          const audio = await item.ready
          try {if (trace) this.deps.local.speechStage?.(trace, "prepared_commit_wait_completed")} catch { /* Diagnostic only. */ }
          if (item.cancelled || this.slots.get(item.owner) !== item.slot || item.user !== this.deps.userId?.() || item.config !== JSON.stringify(item.slot.config)) state = "discarded"
          else {
            this.preparedSpeech.delete(key)
            if (item.timer !== undefined) this.deps.clock.clearTimeout(item.timer)
            try {state = await audio.play(trace)} finally {await audio.cleanup()}
          }
        } catch {state = "discarded"}
        finally {if (this.preparedSpeech.get(key) === item) this.cancelPreparedSpeech(key)}
      }
    } else if (data.kind === "notify") {
      state = await this.deps.local.notify({slug, text: data.text, ...(data.title ? {title: data.title} : {}), ...(data.open ? {open: data.open} : {})})
    } else if (data.audio_url && this.deps.local.prepareSpeech) {
      const audio = await this.deps.local.prepareSpeech(slot?.owner ?? slug, data.text, data.audio_url, trace)
      try {state = await audio.play(trace)} finally {await audio.cleanup()}
    } else state = await this.deps.local.speak(slot?.owner ?? slug, data.text, trace)
    await this.deps.request(`${codeBase(slug)}/code/outputs/${encodeURIComponent(data.output_ref)}/receipt`, "POST",
      {...(slot?.mount ? {mount_id: slot.mount.mount_id} : {}), state, ended_at_ms: this.now()})
  }

  log(slot: {slug: string}, entry: Omit<LogEntry, "at_ms" | "runtime">) {
    const list = this.logs.get(slot.slug) ?? []
    // The Hub takes event_id ≤80 characters; one longer id would reject the whole batch (422).
    list.push({at_ms: this.now(), runtime: "phone", ...entry, ...(entry.event_id !== undefined ? {event_id: entry.event_id.slice(0, 80)} : {})})
    if (list.length > LOG_KEEP) list.splice(0, list.length - LOG_KEEP)
    this.logs.set(slot.slug, list)
    if (list.length >= LOG_BATCH / 2) this.flushLogs(slot.slug)
    else if (this.logTimer === undefined) this.logTimer = this.deps.clock.setTimeout(() => {this.logTimer = undefined; for (const slug of [...this.logs.keys()]) this.flushLogs(slug)}, LOG_FLUSH_MS)
  }
  pendingLogs(slug: string) {return [...(this.logs.get(slug) ?? [])]}
  /** `POST B/code/logs`: ≤200 entries and ≤256 KB per request; accepted even when the mount is gone. */
  flushLogs(slug: string) {
    const list = this.logs.get(slug)
    if (!list?.length) return
    const batch: LogEntry[] = []
    let bytes = 0
    while (list.length && batch.length < LOG_BATCH) {
      const size = JSON.stringify(list[0]).length
      if (batch.length && bytes + size > LOG_BYTES) break
      bytes += size
      batch.push(list.shift()!)
    }
    if (!list.length) this.logs.delete(slug)
    const mount = this.slotBySlug(slug)?.mount
    void this.deps.request(`${codeBase(slug)}/code/logs`, "POST", {...(mount ? {mount_id: mount.mount_id} : {}), entries: batch}).then(() => {
      if (this.logs.get(slug)?.length) this.flushLogs(slug)
    }, () => {
      const rest = this.logs.get(slug) ?? []
      this.logs.set(slug, [...batch, ...rest].slice(-LOG_KEEP))
    })
  }
}
