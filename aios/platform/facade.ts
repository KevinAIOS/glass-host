import {
  CommandSchema,
  EventSchema,
  createHeaderSource,
  createSequenceGuard,
  platformError,
  type Capability,
  type Command,
  type CommandName,
  type Connection,
  type Device,
  type Event,
  type Permission,
  type Result,
} from "../packages/glass-contract/src/index.js"

export type EventBody = {[K in Event["name"]]: Pick<Extract<Event, {name: K}>, "name" | "payload">}[Event["name"]]
/** A pair the adapter connected before, with its live link; the active one is `device`. */
export type KnownDevice = Device & {available: boolean; battery: number | null; charging: boolean | null}
export type PlatformSnapshot = {
  device: Device | null
  connection: Connection
  linkReason?: "meta-authorization" | "meta-unavailable" | "firmware-incompatible"
  /** Every pair paired through AIOS (omitted by adapters that keep a single pair). */
  known?: KnownDevice[]
  capabilities: Capability[]
  permissions: Permission[]
}
export type CommandPayload<K extends CommandName> = {[N in CommandName]: Extract<Command, {name: N}>["payload"]}[K]
/** Releasing an existing resource must remain possible after consent is revoked. */
export function isReleaseCommand<K extends CommandName>(name: K, payload: CommandPayload<K>): boolean {
  return ["aios.gallery.cancel", "aios.device.cancel", "aios.photo.warmup-stop", "aios.discovery.stop",
    "aios.stream.stop", "aios.video.stop", "aios.device.disconnect", "aios.device.forget"].includes(name) ||
    (name === "aios.microphone.configure" && "enabled" in payload && payload.enabled === false)
}
/** Internal host port. Its entire surface uses AIOS types; native identity stays behind it. */
export interface PlatformPort {
  /** Local pairing identities only; must not start an adapter or query hardware. */
  savedDevices?(): KnownDevice[]
  start(): Promise<void>
  foreground?(): Promise<void>
  snapshot(): Promise<PlatformSnapshot>
  listen(event: (body: EventBody) => void, changed: () => void, reset: () => void): () => void
  execute(command: Command): Promise<Result<EventBody[]>>
  stop(): void
  simulateInput(): Result<EventBody>
}

export class GlassPlatform {
  private active = false
  private generation = 0
  private sequence: ReturnType<typeof createHeaderSource>
  private guard: ReturnType<typeof createSequenceGuard>
  private unsubscribe = () => {}
  private busy = false
  private transitioning = false
  private pending: string | null = null
  private request = 0
  private revision = 0
  private state: PlatformSnapshot = {
    device: null,
    connection: {state: "disconnected"},
    capabilities: [],
    permissions: [],
  }
  private stateListeners = new Set<() => void>()
  private eventListeners = new Set<(event: Event) => void>()
  constructor(
    private port: PlatformPort,
    private session = `aios-session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  ) {
    this.sequence = createHeaderSource(session, 1)
    this.guard = createSequenceGuard(session, 1)
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }
  onEvent = (listener: (event: Event) => void) => {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }
  private publish() {
    for (const listener of this.stateListeners) {
      try { listener() } catch { /* One consumer cannot interrupt device lifecycle cleanup. */ }
    }
  }
  private emit(body: EventBody, generation: number, correlation: string | null = null): Event | undefined {
    if (!this.active || generation !== this.generation) return
    const event = EventSchema.parse({...this.sequence(correlation), kind: "aios.event", ...body})
    // Payload correlation follows the envelope for errors as well.
    if (event.name === "aios.error") event.payload.correlation_id = correlation
    console.info(
      "AIOS_PLATFORM_EVENT " +
        JSON.stringify({
          name: event.name,
          device_session: event.device_session,
          generation: event.generation,
          sequence: event.sequence,
          correlation_id: event.correlation_id,
        }),
    )
    for (const listener of this.eventListeners) {
      try { listener(event) } catch { /* Isolate consumers of an already accepted event. */ }
    }
    return event
  }
  private rotate() {
    this.unsubscribe()
    const generation = ++this.generation
    this.sequence = createHeaderSource(this.session, generation)
    this.guard = createSequenceGuard(this.session, generation)
    this.unsubscribe = this.port.listen(
      (body) => this.emit(body, generation),
      () => {
        if (this.active && generation === this.generation && !this.transitioning)
          void this.refresh().catch(() =>
            this.emit({name: "aios.error", payload: platformError("aios.error.internal")}, generation),
          )
      },
      () => {
        if (this.active && generation === this.generation) {
          this.rotate()
          void this.refresh().catch(() => {})
        }
      },
    )
  }
  async start() {
    if (this.active) return
    this.active = true
    this.rotate()
    const generation = this.generation
    try {
      await this.port.start()
      if (this.active && generation === this.generation) await this.refresh()
    } catch (error) {
      if (this.active && generation === this.generation) this.stop()
      throw error
    }
  }
  stop() {
    this.active = false
    this.generation++
    this.revision++
    this.unsubscribe()
    this.port.stop()
    this.busy = false
    this.pending = null
    this.transitioning = false
  }
  async foreground() {
    if (!this.active || this.busy) return
    const generation = this.generation
    await this.port.foreground?.()
    if (this.active && generation === this.generation) await this.refresh()
  }
  async refresh() {
    const revision = ++this.revision,
      generation = this.generation
    const next = await this.port.snapshot()
    if (!this.active || generation !== this.generation || revision !== this.revision) return
    const lost = this.state.connection.state === "connected" && next.connection.state !== "connected"
    const changedDevice = this.state.device?.id !== next.device?.id
    // The App receives its own view, never the adapter's permission/capability objects.
    this.state = {
      device: next.device ? {...next.device} : null,
      connection: {...next.connection},
      linkReason: next.linkReason,
      ...(next.known ? {known: next.known.map((device) => ({...device}))} : {}),
      capabilities: next.capabilities.map((capability) => ({
        ...capability,
        permissions: [...capability.permissions],
        errors: [...capability.errors],
      })),
      permissions: next.permissions.map((permission) => ({...permission})),
    }
    if (!this.transitioning && (lost || changedDevice)) this.rotate()
    this.publish()
  }
  async execute<K extends CommandName>(name: K, payload: CommandPayload<K>): Promise<Result<Event[]>> {
    if (!this.active) return {ok: false, error: platformError("aios.error.not_ready")}
    const interrupt = isReleaseCommand(name, payload)
    if (this.busy && !interrupt) return {ok: false, error: platformError("aios.error.busy")}
    if (this.busy && interrupt) this.rotate()
    const transition = [
      "aios.device.pair",
      "aios.device.reconnect",
      "aios.device.disconnect",
      "aios.device.forget",
    ].includes(name)
    if (transition) this.rotate()
    const generation = this.generation,
      correlation = `aios-request-${++this.request}`
    const parsed = CommandSchema.safeParse({...this.sequence(correlation), kind: "aios.command", name, payload})
    if (!parsed.success) return {ok: false, error: platformError("aios.error.invalid_payload", correlation)}
    const ordered = this.guard(parsed.data)
    if (!ordered.ok) return ordered
    this.busy = true
    this.pending = correlation
    this.transitioning = transition
    try {
      const result = await this.port.execute(parsed.data)
      if (!this.active || generation !== this.generation)
        return {ok: false, error: platformError("aios.error.stale_session", correlation)}
      if (!result.ok) {
        this.emit({name: "aios.error", payload: result.error}, generation, correlation)
        return result
      }
      const events: Event[] = []
      for (const body of result.value) {
        const event = this.emit(body, generation, correlation)
        if (event) events.push(event)
      }
      await this.refresh()
      if (!this.active || generation !== this.generation)
        return {ok: false, error: platformError("aios.error.stale_session", correlation)}
      return {ok: true, value: events}
    } catch {
      return {ok: false, error: platformError("aios.error.internal", correlation)}
    } finally {
      if (this.pending === correlation) {
        this.pending = null
        this.busy = false
        this.transitioning = false
      }
    }
  }
  simulateInput(): Result<Event> {
    if (!this.active) return {ok: false, error: platformError("aios.error.not_ready")}
    const result = this.port.simulateInput()
    if (!result.ok) return result
    const event = this.emit(result.value, this.generation)
    return event ? {ok: true, value: event} : {ok: false, error: platformError("aios.error.stale_session")}
  }
}
