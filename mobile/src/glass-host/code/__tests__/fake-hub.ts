/**
 * A `request()` stand-in that answers the code Experience endpoints the way the
 * contract (§5) says the Hub will, so the phone side is testable alone. It can
 * replay event sequences, answer CAS with conflicts, answer fire with 409, and
 * decide outputs; every call is recorded.
 */
import {bindExperience, type CodeDispatch, type ExperienceDefinition, type ExperienceHostPort, type OutputDecision, type TimerView} from "../../../../modules/miniapp/src/experience"
import {MiniappStreamType} from "../../../../modules/miniapp/src/protocol"
import type {CodeAppPort, CodeRuntimeHost} from "../code-host"
import type {Clock, CodeConfig, CodeEvent, HubMethod, Kv, MountCode} from "../types"

export const SLUG = "multi-pot-timers"
export const OWNER = "dev.aios.multitimer"
export const BASE = `/api/v1/phone/perception/experiences/${SLUG}`

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {super(code)}
}

export function exampleConfig(overrides: Partial<CodeConfig> = {}): CodeConfig {
  return {
    schema_version: "aios.code/v1", sdk: "0.5.0",
    capabilities: ["timers", "output.speak", "output.notify", "store", "local", "camera.capture", "perception.frames", "log", "outputs", "agent.ask", "net.fetch", "peer", "images"],
    phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["mount", "unmount", "signal", "button", "timer", "tool"]},
    tools: [{name: "start_pot_step", runtime: "phone"}],
    timers: {max_active: 24}, network_allow: ["api.gbif.org", "*.example.com"],
    ...overrides,
  }
}

export class FakeClock implements Clock {
  t = 1_700_000_000_000
  private timers: Array<{at: number; fn: () => void; id: number}> = []
  private next = 0
  now = () => this.t
  setTimeout = (fn: () => void, ms: number) => {const id = ++this.next; this.timers.push({at: this.t + Math.max(0, ms), fn, id}); return id}
  clearTimeout = (id: unknown) => {this.timers = this.timers.filter(t => t.id !== id)}
  pending() {return this.timers.length}
  /** Run every timer due within `ms`, in order, letting promises settle in between. */
  async advance(ms: number) {
    const end = this.t + ms
    for (;;) {
      await settle()
      const due = this.timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.timers = this.timers.filter(t => t !== due)
      this.t = Math.max(this.t, due.at)
      due.fn()
    }
    this.t = end
    await settle()
  }
}
export const settle = async (rounds = 12) => {for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))}

export class MemoryKv implements Kv {
  data = new Map<string, unknown>()
  get<T>(key: string) {return this.data.get(key) as T | undefined}
  set(key: string, value: unknown) {this.data.set(key, JSON.parse(JSON.stringify(value)))}
  delete(key: string) {this.data.delete(key)}
}

type Timer = TimerView & {fired_by?: string; event_id?: string}
export class FakeHub {
  calls: Array<{path: string; method: HubMethod; body?: unknown}> = []
  store = new Map<string, {value: unknown; rev: number}>()
  timers = new Map<string, Timer>()
  toolResults: unknown[] = []
  receipts: Array<{ref: string; body: unknown}> = []
  logs: unknown[] = []
  health: unknown[] = []
  acks: unknown[] = []
  assets = new Map<string, {output_id: string; version: string; output: unknown}>()
  images = new Map<string, string>()
  outbox: Array<Record<string, unknown>> = []
  outboxReceipts: unknown[] = []
  mountId = "mount_1"
  decision: Partial<OutputDecision> = {outcome: "played", delivery: "phone_local"}
  /** Return a value (or throw) to override one call. */
  override?: (path: string, method: HubMethod, body: Record<string, unknown>) => unknown
  private refs = 0
  constructor(private readonly clock: FakeClock) {}

  mountCode(overrides: Partial<MountCode> = {}): MountCode {
    return {mount_id: this.mountId, installation: "2026-10-08T10:00:00+00:00:1", timers: [...this.timers.values()].filter(t => t.owner_runtime === "phone" && ["scheduled", "paused"].includes(t.state)),
      pending_lifecycle: [], server: false, limits: {handler_ms: 2000, tool_ms: 3000, memory_mb: 64, events_per_min: 120}, health: "ok", user_ref: "r".repeat(24), ...overrides}
  }
  of(path: string, method?: HubMethod) {return this.calls.filter(c => c.path.startsWith(path) && (!method || c.method === method))}

  request = async (path: string, method: HubMethod, raw?: unknown): Promise<unknown> => {
    const body = (raw ?? {}) as Record<string, unknown>
    this.calls.push({path, method, ...(raw === undefined ? {} : {body: raw})})
    await Promise.resolve()
    const replaced = this.override?.(path, method, body)
    if (replaced !== undefined) return replaced
    const url = new URL(path, "http://hub")
    const mountId = url.searchParams.get("mount_id") ?? body.mount_id
    const route = url.pathname.startsWith(BASE + "/code") ? url.pathname.slice(BASE.length + 5) : url.pathname
    if (route.startsWith("/logs")) {this.logs.push(...(body.entries as unknown[])); return {ok: true, accepted: (body.entries as unknown[]).length}}
    if (url.pathname.startsWith("/api/v1/phone/code/outbox")) return this.outboxRoute(url, method, body)
    if (url.pathname.startsWith("/api/v1/artifacts/")) return {ok: true, path: url.pathname, method}
    if (route.startsWith("/outputs/") && route.endsWith("/receipt")) {this.receipts.push({ref: route.split("/")[2], body}); return {ok: true}}
    if (mountId !== this.mountId) throw new HttpError(409, "MOUNT_EXPIRED")
    const now = this.clock.now()
    const parts = route.split("/").filter(Boolean).map(decodeURIComponent)
    switch (parts[0]) {
      case "store": {
        if (parts.length === 1) {
          const prefix = url.searchParams.get("prefix") ?? ""
          return {items: [...this.store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({key, ...v})), next: null}
        }
        const current = this.store.get(parts[1]) ?? {value: null, rev: 0}
        if (method === "GET") return current
        if (body.expected_rev !== current.rev) return {ok: false, code: "STORE_CONFLICT", current}
        if (body.value === null) {this.store.delete(parts[1]); return {ok: true, rev: current.rev + 1}}
        this.store.set(parts[1], {value: body.value, rev: current.rev + 1})
        return {ok: true, rev: current.rev + 1}
      }
      case "timers": {
        if (parts.length === 1) return {timers: [...this.timers.values()]}
        const id = parts[1], timer = this.timers.get(id)
        if (method === "PUT") {
          const due = typeof body.at_ms === "number" ? body.at_ms : now + Number(body.in_ms)
          const view: Timer = {timer_id: id, owner_runtime: "phone", state: "scheduled", due_at_ms: due, remaining_ms: null, payload: (body.payload ?? null) as never,
            fallback: String(body.fallback ?? "none"), created_at_ms: now}
          if (timer && timer.due_at_ms !== due) throw new HttpError(409, "TIMER_ID_CONFLICT")
          if (!timer) this.timers.set(id, view)
          return this.timers.get(id)
        }
        if (!timer) throw new HttpError(404, "TIMER_NOT_FOUND")
        if (method === "DELETE") {
          if (timer.state === "fired") throw new HttpError(409, "TIMER_ALREADY_FIRED")
          timer.state = "cancelled"
          return {ok: true, state: "cancelled"}
        }
        if (parts[2] === "pause") {timer.remaining_ms = (timer.due_at_ms ?? now) - now; timer.due_at_ms = null; timer.state = "paused"; return {...timer}}
        if (parts[2] === "resume") {timer.due_at_ms = now + (timer.remaining_ms ?? 0); timer.remaining_ms = null; timer.state = "scheduled"; return {...timer}}
        if (parts[2] === "fire") {
          if (timer.state === "fired") throw new HttpError(409, "TIMER_ALREADY_FIRED")
          if (timer.state === "cancelled") throw new HttpError(409, "TIMER_CANCELLED")
          if ((timer.due_at_ms ?? 0) - now > 2000) throw new HttpError(409, "TIMER_NOT_DUE")
          timer.state = "fired"; timer.fired_by = "phone"
          const event: CodeEvent = {event_id: `cev_timer_${id}`, type: "timer", seq: 0, at_ms: now, runtime: "phone", installation: "0.6.0",
            data: {timer_id: id, payload: timer.payload, due_at_ms: timer.due_at_ms ?? now, fired_at_ms: Number(body.fired_at_ms), late_ms: now - (timer.due_at_ms ?? now), fired_by: "phone"}}
          return {ok: true, event}
        }
        break
      }
      case "tool-results": this.toolResults.push(body); return {ok: true}
      case "lifecycle": this.acks.push(body); return {ok: true}
      case "health": this.health.push(body); return {ok: true}
      case "outputs": return {output_ref: `utt_${++this.refs}`, outcome: "played", delivery: "phone_local", ...this.decision}
      case "assets": {
        const key = parts[1], current = this.assets.get(key)
        if (method === "GET") return current ?? {output: null}
        if ((current?.version ?? null) !== body.expected_version) throw new HttpError(409, "OUTPUT_VERSION_CONFLICT")
        // Like the Hub: the version is an opaque string; evidence comes back as entry ids.
        const next = {output_id: current?.output_id ?? `out_${key}`, version: `v_${Number(current?.version.slice(2) ?? 0) + 1}`, output: body.output}
        this.assets.set(key, next)
        return {output_id: next.output_id, version: next.version, evidence_entry_ids: ((body.evidence as unknown[] | undefined) ?? []).map((_, i) => `ent_${key}_${i + 1}`)}
      }
      case "images": {
        if (method === "POST") {const ref = `img_${++this.refs}`; this.images.set(ref, String(body.image)); return {image_ref: ref, expires_at_ms: now + 86_400_000, width: 10, height: 10}}
        if (!this.images.has(parts[1])) throw new HttpError(410, "IMAGE_REF_EXPIRED")
        return {mime: "image/jpeg", width: 10, height: 10, bytes_base64: this.images.get(parts[1])!.split(",")[1]}
      }
      case "agent": return parts[1] === "ask" ? {text: `answer to ${String(body.prompt)}`, run_id: "run_ask", usage: {input_tokens: 1, output_tokens: 1}} : {ok: true, activity_id: "act", session_id: "ses", started: true}
      case "net": return {status: 200, headers: {"content-type": "application/json"}, body: "{}", truncated: false}
      case "peer": return {ok: true}
      case "schedules": return []
    }
    throw new HttpError(404, `NO_ROUTE ${method} ${route}`)
  }

  private cursor = 0
  private outboxRoute(url: URL, method: HubMethod, body: Record<string, unknown>) {
    if (method === "POST") {this.outboxReceipts.push({item: url.pathname.split("/")[6], ...body}); return {ok: true}}
    const after = Number(url.searchParams.get("after") ?? 0)
    const items = this.outbox.filter(i => Number(i.cursor) > after)
    this.outbox = this.outbox.filter(i => Number(i.cursor) > after && !items.includes(i))
    if (items.length) this.cursor = Math.max(this.cursor, ...items.map(i => Number(i.cursor)))
    return {items: items.map(({cursor: _c, ...item}) => item), cursor: Math.max(after, this.cursor), epoch: "boot-1"}
  }
}

/**
 * A fake App context: the real SDK `bindExperience` wired straight to the Host,
 * so tests run the same dispatch path as a JSContext would.
 */
export class FakeApp implements CodeAppPort {
  host!: CodeRuntimeHost
  running = false
  launches = 0
  restarts = 0
  private stream?: (data: unknown) => void
  /** Set to make the next launch never answer READY (or hang). */
  hangReady = false
  constructor(private readonly definition: () => ExperienceDefinition, private readonly owner = OWNER) {}
  async ensure(owner: string) {
    if (owner !== this.owner || this.running) return
    this.running = true
    this.launches++
    const port: ExperienceHostPort = {
      sendRequest: async <T>(payload: object) => {
        if (this.hangReady && (payload as {type?: string}).type === "aios_code_ready") return new Promise<T>(() => {})
        try {return await this.host.appRequest(owner, payload as Record<string, unknown>) as T} catch (error) {
          const e = error as {code?: string; message?: string; retryable?: boolean; details?: unknown}
          throw {code: e.code, message: e.message, retryable: e.retryable, details: e.details}
        }
      },
      _subscribe: (stream, handler) => {if (stream === MiniappStreamType.CODE_EVENT) this.stream = handler; return () => {}},
      connect: async () => {},
      storage: {get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => []},
    }
    void bindExperience(port, this.definition()).ready.catch(() => {})
  }
  async restart(owner: string) {
    this.restarts++
    this.running = false
    this.stream = undefined
    this.host.appGone(owner)
  }
  deliver(owner: string, dispatch: CodeDispatch) {
    if (owner !== this.owner || !this.running || !this.stream) return false
    const stream = this.stream
    setTimeout(() => stream(dispatch), 0)
    return true
  }
}
