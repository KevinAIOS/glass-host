/**
 * The Host side of `session.*` (契约 §4, §5.2). Every Hub call carries the
 * mount_id and goes through the phone account transport; the App never holds
 * the device token. Capability and argument checks happen here, before the
 * Hub sees anything, so a modified bundle gains nothing.
 */
import {AiosCodeError, type CaptureView, type Json, type OutputDecision, type TimerView} from "../../../modules/miniapp/src/experience"
import type {CodeTimers, TimerSlot} from "./code-timers"
import {codeBase, ID_PATTERN, STORE_KEY_PATTERN, type CodeConfig, type HubRequest, type LogEntry, type MountCode} from "./types"

import {codeAudioTrace, type CodeAudioTrace} from "../diagnostics/guardian-trace"

export interface ApiSlot extends TimerSlot {
  config: CodeConfig
  mount: MountCode | null
  /** Agent asks in flight from this slot (tools may run nested meanwhile). */
  askInFlight: number
  /** The innermost running dispatch, if any. */
  current(): {kind: "event" | "tool"; type: string; nestedInAsk: boolean; eventId?: string} | null
}
export interface CodeCameraPort {
  capture(slot: ApiSlot, request: {intent_id: string; max_side?: number; reason?: string}): Promise<CaptureView>
  status(slot: ApiSlot, intentId: string): CaptureView | null
  cancel(slot: ApiSlot, intentId: string): Promise<CaptureView>
}
export type SpeakOutcome = "played" | "interrupted" | "discarded"
export interface PreparedCodeSpeech {
  play(trace?: CodeAudioTrace): Promise<SpeakOutcome>
  cleanup(): Promise<void>
}
export interface CodeLocalPorts {
  /** Private Host computation only: never publishes speaker state or starts playback. */
  prepareSpeech?(owner: string, text: string, audioUrl?: string, trace?: CodeAudioTrace): Promise<PreparedCodeSpeech>
  /** Host TTS on the user's current audio route; resolves when playback ends. */
  speak(owner: string, text: string, trace?: CodeAudioTrace): Promise<SpeakOutcome>
  trace?(value: CodeAudioTrace): void
  speechStage?(value: CodeAudioTrace, stage: "guardian_output_received" | "prepared_commit_wait_started" | "prepared_commit_wait_completed"): void
  /** A local system notification (works without glasses). */
  notify(item: {slug: string; title?: string; text: string; open?: string; urgency?: string}): Promise<"posted" | "discarded">
  /** Base64 JPEG of a photo the Host captured for this owner (`photo_ref`). */
  readPhoto?(owner: string, photoRef: string): Promise<{base64: string; mime: string}>
}
export interface CodeApiHost {
  request: HubRequest
  now(): number
  timers: CodeTimers
  camera?: CodeCameraPort
  local: CodeLocalPorts
  log(slot: ApiSlot, entry: Omit<LogEntry, "at_ms" | "runtime">): void
  /** Called while an ask is pending so queued tool calls can run nested. */
  askStarted(slot: ApiSlot): void
  report(error: unknown): void
}

const CAPABILITY: Record<string, string | null> = {
  "memory.remember": "memory", "memory.search": "memory", "memory.forget": "memory",
  "store.get": "store", "store.cas": "store", "store.list": "store",
  "timers.schedule": "timers", "timers.cancel": "timers", "timers.pause": "timers", "timers.resume": "timers", "timers.get": "timers", "timers.list": "timers",
  "schedules.list": "schedules", "schedules.set": "schedules",
  "output.speak": "output.speak", "output.notify": "output.notify",
  "outputs.read": "outputs", "outputs.write": "outputs",
  "materials.add": "materials", "materials.query": "materials", "materials.get": "materials", "materials.delete": "materials", "materials.keepEvidence": "materials",
  "images.upload": "images", "images.get": "images",
  "camera.capture": "camera.capture", "camera.status": "camera.capture", "camera.cancel": "camera.capture",
  "net.fetch": "net.fetch",
  "agent.ask": "agent.ask", "agent.start": "agent.start", "agent.send": "agent.start", "agent.stop": "agent.start",
  "peer.send": "peer",
  "log.write": null,
}
const invalid = (field: string, message = `invalid ${field}`) => new AiosCodeError("INVALID_ARGUMENT", message, false, {field})
const str = (value: unknown, field: string, max: number, min = 1, pattern?: RegExp): string => {
  if (typeof value !== "string" || value.length < min || value.length > max || (pattern && !pattern.test(value))) throw invalid(field)
  return value
}
const optional = <T>(value: T | undefined, check: (v: T) => unknown) => {if (value !== undefined) check(value)}
const enc = encodeURIComponent
const size = (value: unknown) => {try {return JSON.stringify(value ?? null).length} catch {return Infinity}}

/** HTTP failures → AiosCodeError (retryable for transport / 5xx / 429). */
export function codeError(error: unknown): AiosCodeError {
  if (error instanceof AiosCodeError) return error
  const e = (error ?? {}) as {status?: number; code?: unknown; message?: unknown; detail?: unknown}
  const status = e.status
  const raw = typeof e.code === "string" ? e.code : typeof e.detail === "string" ? e.detail : typeof e.message === "string" ? e.message : ""
  const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(raw) ? raw : status === undefined ? "HUB_UNREACHABLE" : status === 429 ? "RATE_LIMITED" : status >= 500 ? "INTERNAL" : `HTTP_${status}`
  const retryable = status === undefined || status >= 500 || status === 429 || code === "HUB_UNREACHABLE" || code === "MEMORY_IN_PROGRESS"
  return new AiosCodeError(code, typeof e.message === "string" && e.message ? e.message : code, retryable)
}

export class CodeApi {
  constructor(private readonly host: CodeApiHost) {}

  async call(slot: ApiSlot, api: string, rawArgs: unknown): Promise<unknown> {
    if (!(api in CAPABILITY)) throw new AiosCodeError("NOT_AVAILABLE_ON_RUNTIME", `${api} is not a phone session API`)
    const capability = CAPABILITY[api]
    if (capability && !slot.config.capabilities.includes(capability))
      throw new AiosCodeError("CAPABILITY_NOT_DECLARED", `${capability} is not declared in code.capabilities`)
    const args = (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>
    if (api === "log.write") return this.logWrite(slot, args)
    try {return await this.dispatch(slot, api, args)} catch (error) {
      const e = codeError(error)
      if (e.code === "QUOTA_EXCEEDED" || e.code === "RATE_LIMITED") this.host.log(slot, {level: "warn", kind: "quota", msg: `${api}: ${e.code}`})
      throw e
    }
  }

  private mount(slot: ApiSlot): string {
    if (!slot.mount) throw new AiosCodeError("MOUNT_EXPIRED", "This Experience is not mounted on the phone")
    return slot.mount.mount_id
  }
  private base(slot: ApiSlot) {return `${codeBase(slot.slug)}/code`}
  private get(slot: ApiSlot, path: string, query: Record<string, unknown> = {}) {
    const params = Object.entries({mount_id: this.mount(slot), ...query}).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${enc(k)}=${enc(String(v))}`).join("&")
    return this.host.request(`${this.base(slot)}${path}?${params}`, "GET")
  }
  private send(slot: ApiSlot, method: "POST" | "PUT" | "DELETE", path: string, body: Record<string, unknown> = {}, timeoutMs?: number) {
    if (method === "DELETE") return this.host.request(`${this.base(slot)}${path}?mount_id=${enc(this.mount(slot))}`, "DELETE")
    return this.host.request(`${this.base(slot)}${path}`, method, {mount_id: this.mount(slot), ...body}, timeoutMs ? {timeoutMs} : undefined)
  }

  private async dispatch(slot: ApiSlot, api: string, a: Record<string, unknown>): Promise<unknown> {
    switch (api) {
      // Network work uses the existing async transport; no foreground cache read or refresh.
      case "memory.remember": case "memory.search": case "memory.forget": {
        const request_id = str(a.request_id, "request_id", 80, 1, ID_PATTERN)
        const {request_id: _requestId, ...args} = a
        return this.send(slot, "POST", `/memory/${api.split(".")[1]}`, {request_id, arguments: args}, 35_000)
      }
      case "store.get": return this.get(slot, `/store/${enc(str(a.key, "key", 128, 1, STORE_KEY_PATTERN))}`)
      case "store.cas": {
        const key = str(a.key, "key", 128, 1, STORE_KEY_PATTERN)
        if (!Number.isSafeInteger(a.expected_rev) || (a.expected_rev as number) < 0) throw invalid("expected_rev")
        if (size(a.value) > 64 * 1024) throw new AiosCodeError("QUOTA_EXCEEDED", "a value is at most 64 KB", false, {limit: 65536})
        return this.send(slot, "POST", `/store/${enc(key)}/cas`, {expected_rev: a.expected_rev, value: a.value ?? null})
      }
      case "store.list": {
        optional(a.prefix as string | undefined, v => str(v, "prefix", 128, 0))
        const limit = a.limit === undefined ? undefined : Number(a.limit)
        if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw invalid("limit")
        return this.get(slot, "/store", {prefix: a.prefix, after: a.after, limit})
      }
      case "timers.schedule": return this.schedule(slot, a)
      case "timers.cancel": {
        const id = str(a.id, "id", 80, 1, ID_PATTERN)
        this.host.timers.untrack(slot.owner, id)
        try {return await this.send(slot, "DELETE", `/timers/${enc(id)}`)} catch (error) {
          if (codeError(error).code === "TIMER_ALREADY_FIRED") return {ok: false, state: "fired"}
          throw error
        }
      }
      case "timers.pause": case "timers.resume": {
        const id = str(a.id, "id", 80, 1, ID_PATTERN)
        const view = await this.send(slot, "POST", `/timers/${enc(id)}/${api === "timers.pause" ? "pause" : "resume"}`) as TimerView
        this.host.timers.track(slot, view)
        return view
      }
      case "timers.list": return ((await this.get(slot, "/timers")) as {timers?: TimerView[]})?.timers ?? []
      case "timers.get": {
        const id = str(a.id, "id", 80, 1, ID_PATTERN)
        return (((await this.get(slot, "/timers")) as {timers?: TimerView[]})?.timers ?? []).find(t => t.timer_id === id) ?? null
      }
      case "schedules.list": return this.get(slot, "/schedules")
      case "schedules.set": {
        const id = str(a.id, "id", 40)
        return this.send(slot, "PUT", `/schedules/${enc(id)}`, pick(a, ["enabled", "at", "days"]))
      }
      case "output.speak": case "output.notify": return this.output(slot, api === "output.speak" ? "speak" : "notify", a)
      case "outputs.read": {
        const doc = await this.get(slot, `/assets/${enc(str(a.key, "key", 128))}`) as {output?: unknown}
        return doc?.output === null || doc?.output === undefined ? null : doc
      }
      case "outputs.write": {
        const key = str(a.key, "key", 128)
        // The Hub's Assets version is an opaque string; null creates.
        if (a.expected_version !== null && !(typeof a.expected_version === "string" && a.expected_version.length > 0 && a.expected_version.length <= 200)) throw invalid("expected_version")
        const evidence = await this.evidence(slot, a.evidence)
        return this.send(slot, "PUT", `/assets/${enc(key)}`, {output: a.output, expected_version: a.expected_version ?? null, ...(evidence ? {evidence} : {})})
      }
      case "materials.add": return this.materials(slot, "POST", "", a.entry)
      case "materials.query": return this.materials(slot, "POST", "/query", a.q)
      case "materials.keepEvidence": return this.materials(slot, "POST", "/keep-evidence", a.request)
      case "materials.get": return this.materials(slot, "GET", `/${enc(str(a.entry_id, "entry_id", 200))}`)
      case "materials.delete": return this.materials(slot, "DELETE", `/${enc(str(a.entry_id, "entry_id", 200))}?confirmed=true`)
      case "images.upload": return this.upload(slot, str(a.photo_ref, "photo_ref", 200))
      case "images.get": return this.get(slot, `/images/${enc(str(a.image_ref, "image_ref", 200))}`)
      case "camera.capture": case "camera.status": case "camera.cancel": {
        if (!this.host.camera) throw new AiosCodeError("CAMERA_UNAVAILABLE", "This Host has no camera")
        const intent = str(a.intent_id, "intent_id", 80, 1, ID_PATTERN)
        if (api === "camera.status") return this.host.camera.status(slot, intent)
        if (api === "camera.cancel") return this.host.camera.cancel(slot, intent)
        this.mount(slot)
        optional(a.max_side as number | undefined, v => {if (!(Number.isInteger(v) && v >= 64 && v <= 4096)) throw invalid("max_side")})
        optional(a.reason as string | undefined, v => str(v, "reason", 200))
        return this.host.camera.capture(slot, {intent_id: intent, ...(a.max_side !== undefined ? {max_side: a.max_side as number} : {}), ...(a.reason !== undefined ? {reason: a.reason as string} : {})})
      }
      case "net.fetch": return this.fetch(slot, a)
      case "agent.ask": return this.ask(slot, a)
      case "agent.start": {
        optional(a.accepts_user_turns, value => {if (typeof value !== "boolean") throw invalid("accepts_user_turns")})
        return this.send(slot, "POST", "/agent/start", {reason: str(a.reason, "reason", 400),
          ...(a.context !== undefined ? {context: str(a.context, "context", 8000, 0)} : {}),
          ...(a.accepts_user_turns !== undefined ? {accepts_user_turns: a.accepts_user_turns} : {})}, 20_000)
      }
      case "agent.send": return this.send(slot, "POST", "/agent/send", {text: str(a.text, "text", 4000)})
      case "agent.stop": return this.send(slot, "POST", "/agent/stop")
      case "peer.send": {
        const topic = str(a.topic, "topic", 40, 1, /^[a-z0-9_.-]{1,40}$/)
        if (size(a.body) > 16 * 1024) throw new AiosCodeError("QUOTA_EXCEEDED", "a peer body is at most 16 KB", false, {limit: 16384})
        return this.send(slot, "POST", "/peer", {topic, body: a.body ?? null})
      }
    }
    throw new AiosCodeError("NOT_AVAILABLE_ON_RUNTIME", `${api} is not a phone session API`)
  }

  private async schedule(slot: ApiSlot, a: Record<string, unknown>) {
    const id = str(a.id, "id", 80, 1, ID_PATTERN)
    const hasAt = a.at_ms !== undefined, hasIn = a.in_ms !== undefined
    if (hasAt === hasIn) throw invalid(hasAt ? "in_ms" : "at_ms", "give exactly one of at_ms and in_ms")
    const due = hasAt ? Number(a.at_ms) : this.host.now() + Number(a.in_ms)
    if (!Number.isFinite(due) || due < this.host.now() + 1000 || due > this.host.now() + 30 * 86_400_000)
      throw invalid(hasAt ? "at_ms" : "in_ms", "the due time must be between now+1 s and now+30 d")
    if (size(a.payload) > 4096) throw invalid("payload", "payload is at most 4 KB")
    if (a.fallback !== undefined && !["server", "notify", "none"].includes(String(a.fallback))) throw invalid("fallback")
    if (a.fallback === "server" && !slot.config.server?.handlers.includes("timer")) throw invalid("fallback", "fallback \"server\" needs a server timer handler")
    optional(a.fallback_text as string | undefined, v => str(v, "fallback_text", 2000))
    const view = await this.send(slot, "PUT", `/timers/${enc(id)}`, pick(a, ["at_ms", "in_ms", "payload", "fallback", "fallback_text"])) as TimerView
    this.host.timers.track(slot, view)
    return view
  }

  /** `onUtterance` returned `{reply}`: same as speak, always solicited. */
  reply(slot: ApiSlot, text: string, awaitAnswerMs?: number): Promise<OutputDecision> {
    return this.output(slot, "speak", {text, ...(awaitAnswerMs !== undefined ? {await_answer_ms: awaitAnswerMs} : {})}, true).catch(error => {throw codeError(error)})
  }
  private async output(slot: ApiSlot, kind: "speak" | "notify", a: Record<string, unknown>, reply = false): Promise<OutputDecision> {
    const text = str(a.text, "text", 2000)
    optional(a.urgency as string | undefined, v => {if (!["low", "normal", "high"].includes(v)) throw invalid("urgency")})
    // Same limits as the Hub (B/code/outputs): title ≤80, dedupe_key ≤120.
    optional(a.dedupe_key as string | undefined, v => str(v, "dedupe_key", 120))
    optional(a.await_answer_ms as number | undefined, v => {if (!(Number.isInteger(v) && v >= 0 && v <= 30_000)) throw invalid("await_answer_ms")})
    optional(a.title as string | undefined, v => str(v, "title", 80))
    optional(a.open as string | undefined, v => str(v, "open", 200))
    optional(a.audio_url as string | undefined, v => str(v, "audio_url", 350000))
    const current = slot.current()
    // Only the trusted Host decides "solicited": a reply while onUtterance runs.
    const solicited = reply || current?.type === "utterance"
    const rawDecision = await this.send(slot, "POST", "/outputs", {kind, text,
      ...(current?.eventId ? {source_event_id: current.eventId} : {}),
      ...pick(a, kind === "speak" ? ["urgency", "dedupe_key", "await_answer_ms", "audio_url"] : ["title", "urgency", "dedupe_key", "open"]), ...(solicited ? {solicited: true} : {})}) as OutputDecision & {diagnostic?: unknown}
    const {diagnostic, ...decision} = rawDecision
    if (decision?.delivery === "phone_local") void this.deliverLocal(slot, kind, decision, text, a, codeAudioTrace(slot.slug, decision.output_ref, diagnostic)).catch(error => this.host.report(error))
    return decision
  }
  /** Played locally by the Host, then acknowledged; the Hub opens the keep-alive / answer window on "played". */
  private async deliverLocal(slot: ApiSlot, kind: "speak" | "notify", decision: OutputDecision, text: string, a: Record<string, unknown>, trace?: CodeAudioTrace) {
    const notify = kind === "notify" || decision.fallback === "phone_notification"
    if (decision.outcome === "suppressed" && !decision.fallback) return
    let state: string
    try {if (trace) this.host.local.trace?.(trace)} catch { /* Diagnostic only. */ }
    try {if (trace) this.host.local.speechStage?.(trace, "guardian_output_received")} catch { /* Diagnostic only. */ }
    if (notify) state = await this.host.local.notify({slug: slot.slug, text, ...(typeof a.title === "string" ? {title: a.title} : {}), ...(typeof a.open === "string" ? {open: a.open} : {}), ...(typeof a.urgency === "string" ? {urgency: a.urgency} : {})})
    else if (decision.outcome === "played" || decision.fallback === "voice") {
      if (typeof a.audio_url === "string" && this.host.local.prepareSpeech) {
        const audio = await this.host.local.prepareSpeech(slot.owner, text, a.audio_url, trace)
        try {state = await audio.play(trace)} finally {await audio.cleanup()}
      } else state = await this.host.local.speak(slot.owner, text, trace)
    }
    else return
    const mount = slot.mount
    await this.host.request(`${this.base(slot)}/outputs/${enc(decision.output_ref)}/receipt`, "POST",
      {...(mount ? {mount_id: mount.mount_id} : {}), state, ended_at_ms: this.host.now()})
  }

  private async evidence(slot: ApiSlot, raw: unknown) {
    if (raw === undefined) return undefined
    if (!Array.isArray(raw) || raw.length > 12) throw invalid("evidence", "evidence is at most 12 images")
    const out: Array<{image_ref: string; captured_at_ms?: number}> = []
    for (const item of raw as Array<Record<string, unknown>>) {
      const ref = typeof item?.image_ref === "string" ? item.image_ref : typeof item?.photo_ref === "string" ? (await this.upload(slot, item.photo_ref)).image_ref : null
      if (!ref) throw invalid("evidence")
      out.push({image_ref: ref, ...(typeof item.captured_at_ms === "number" ? {captured_at_ms: item.captured_at_ms} : {})})
    }
    return out
  }
  private async upload(slot: ApiSlot, photoRef: string): Promise<{image_ref: string; expires_at_ms: number}> {
    if (!this.host.local.readPhoto) throw new AiosCodeError("NOT_AVAILABLE_ON_RUNTIME", "This Host cannot read photos")
    const photo = await this.host.local.readPhoto(slot.owner, photoRef).catch(() => {throw new AiosCodeError("IMAGE_REF_EXPIRED", "That photo is no longer on the phone", false, {field: "photo_ref"})})
    if (photo.base64.length > Math.ceil((4 * 1024 * 1024) / 3) * 4) throw new AiosCodeError("QUOTA_EXCEEDED", "an image is at most 4 MB", false, {limit: 4194304})
    return await this.send(slot, "POST", "/images", {image: `data:${photo.mime};base64,${photo.base64}`}, 30_000) as {image_ref: string; expires_at_ms: number}
  }
  private materials(slot: ApiSlot, method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
    const url = `/api/v1/artifacts/${enc(slot.slug)}/materials${path}`
    return this.host.request(url, method, method === "POST" ? (body ?? {}) : undefined).catch(error => {
      const e = codeError(error)
      throw new AiosCodeError(e.code.startsWith("MATERIALS_") ? e.code : `MATERIALS_${e.code}`, e.message, e.retryable)
    })
  }
  private async fetch(slot: ApiSlot, a: Record<string, unknown>) {
    const url = str(a.url, "url", 4096)
    let parsed: URL
    try {parsed = new URL(url)} catch {throw invalid("url")}
    if (parsed.protocol !== "https:" || (parsed.port && parsed.port !== "443")) throw new AiosCodeError("NET_SCHEME_NOT_ALLOWED", "only https on port 443")
    const host = parsed.hostname.toLowerCase()
    const allowed = (slot.config.network_allow ?? []).some(rule => rule.startsWith("*.") ? host.endsWith(rule.slice(1).toLowerCase()) : host === rule.toLowerCase())
    if (!allowed) throw new AiosCodeError("NET_HOST_NOT_ALLOWED", `${host} is not in network_allow`)
    const timeout = a.timeout_ms === undefined ? 10_000 : Number(a.timeout_ms)
    if (!(Number.isInteger(timeout) && timeout > 0 && timeout <= 10_000)) throw invalid("timeout_ms")
    if (a.body !== undefined && a.body_base64 !== undefined) throw invalid("body", "give body or body_base64, not both")
    return this.send(slot, "POST", "/net/fetch", {url, method: typeof a.method === "string" ? a.method.toUpperCase() : "GET",
      headers: a.headers && typeof a.headers === "object" ? a.headers : {}, ...pick(a, ["body", "body_base64"]), timeout_ms: timeout}, timeout + 5000)
  }
  private async ask(slot: ApiSlot, a: Record<string, unknown>) {
    if (slot.current()?.nestedInAsk) throw new AiosCodeError("AGENT_REENTRANT", "A code tool called by the agent cannot ask the agent again")
    const prompt = str(a.prompt, "prompt", 8000)
    optional(a.context as string | undefined, v => str(v, "context", 8000, 0))
    optional(a.tools as string | undefined, v => {if (!["experience", "none"].includes(v)) throw invalid("tools")})
    const timeout = a.timeout_ms === undefined ? 30_000 : Number(a.timeout_ms)
    if (!(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 60_000)) throw invalid("timeout_ms")
    if (a.attach !== undefined && (!Array.isArray(a.attach) || a.attach.length > 4)) throw invalid("attach", "attach is at most 4 images")
    const attach: string[] = []
    for (const ref of (a.attach as unknown[] | undefined) ?? []) {
      if (typeof ref !== "string") throw invalid("attach")
      attach.push(ref.startsWith("img_") ? ref : (await this.upload(slot, ref)).image_ref)
    }
    slot.askInFlight++
    this.host.askStarted(slot)
    try {
      return await this.send(slot, "POST", "/agent/ask", {prompt, ...(attach.length ? {attach} : {}), ...pick(a, ["schema", "context", "tools", "request_id"]), timeout_ms: timeout}, timeout + 5000)
    } finally {slot.askInFlight--}
  }
  private logWrite(slot: ApiSlot, a: Record<string, unknown>) {
    const level = ["debug", "info", "warn", "error"].includes(String(a.level)) ? a.level as LogEntry["level"] : "info"
    const kind = a.kind === "console" ? "console" : "api"
    const fields = a.fields !== undefined && size(a.fields) <= 4096 ? a.fields as Json : undefined
    this.host.log(slot, {level, kind, msg: String(a.msg ?? "").slice(0, 2000), ...(fields !== undefined ? {fields} : {})})
    return {ok: true}
  }
}

function pick(source: Record<string, unknown>, keys: string[]) {
  const out: Record<string, unknown> = {}
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key]
  return out
}
