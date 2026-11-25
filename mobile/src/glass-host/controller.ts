import type {Command, CommandName, Connection, Device, Event} from "../../../aios/packages/glass-contract/src/index.js"
import type {GlassPlatform, CommandPayload} from "../../../aios/platform/facade"
import type {Copy} from "./copy"

type Snapshot = ReturnType<GlassPlatform["getSnapshot"]>
type Phase = "idle" | "loading" | "scanning" | "connecting" | "disconnecting" | "forgetting" | "sending"
export type HostEvent = {id: number; kind: "input" | "output"; text: string; simulated: boolean}
export type HostState = {
  phase: Phase
  device: Device | null
  connection: Connection
  linkReason?: "meta-authorization" | "meta-unavailable" | "firmware-incompatible"
  /** Every pair known to the adapter, with its live link (PlatformSnapshot.known). */
  known?: Snapshot["known"]
  /** Adapter capability declarations (PlatformSnapshot.capabilities). */
  capabilities?: Snapshot["capabilities"]
  candidates: Device[]
  searched: boolean
  error: string
  errorCode?: string
  output: string
  events: HostEvent[]
}

/** The Host consumes AIOS state, commands and events; native records remain in the adapter. */
export class GlassHostController {
  private state: HostState = {
    phase: "idle",
    device: null,
    connection: {state: "disconnected"},
    candidates: [],
    searched: false,
    error: "",
    output: "",
    events: [],
  }
  private listeners = new Set<() => void>()
  private cleanup: (() => void)[] = []
  private active = false
  private lifetime = 0
  private eventId = 0
  private inputTask: Promise<boolean> = Promise.resolve(false)
  constructor(private platform: GlassPlatform, private copy: Copy) {}
  getSnapshot = () => this.state
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  private publish(patch: Partial<HostState>) {
    this.state = {...this.state, ...patch}
    for (const listener of this.listeners) listener()
  }
  private sync() {
    if (!this.active) return
    const {device, connection, linkReason, known, capabilities} = this.platform.getSnapshot()
    const clear = connection.state !== "connected" || device?.id !== this.state.device?.id
    this.publish({device, connection, linkReason, known, capabilities, ...(clear ? {output: ""} : {})})
  }
  async start() {
    console.info("AIOS_HOST_DEVICE_START", {lifetime: this.lifetime, active: this.active,
      hasDevice: this.state.device !== null, connection: this.state.connection.state,
      phase: this.active ? "already_active" : "starting"})
    if (this.active) return
    this.active = true
    const lifetime = ++this.lifetime
    this.publish({phase: "loading", error: ""})
    this.cleanup = [
      this.platform.subscribe(() => this.sync()),
      this.platform.onEvent((event) => {
        if (event.name === "aios.input.action") this.inputTask = this.receiveInput(event)
      }),
    ]
    try {
      await this.platform.start()
      if (this.active && lifetime === this.lifetime) {
        this.sync()
        console.info("AIOS_HOST_DEVICE_START", {lifetime, active: this.active,
          hasDevice: this.state.device !== null, connection: this.state.connection.state, phase: "completed"})
      }
    } catch (error) {
      console.warn("AIOS_HOST_DEVICE_START_FAILED", {lifetime, error: String(error)})
      if (this.active && lifetime === this.lifetime) {
        // Permit a later explicit start. Do not let an obsolete failure stop a newer
        // lifecycle, and never introduce automatic retries on the interaction path.
        try { this.stop() } catch (cleanupError) {
          console.warn("AIOS_HOST_DEVICE_START_CLEANUP_FAILED", {lifetime, error: String(cleanupError)})
        }
        this.publish({phase: "idle", error: this.copy.storageFailed})
      }
    } finally {
      if (this.active && lifetime === this.lifetime) this.publish({phase: "idle"})
    }
  }
  async refreshConnection() {
    if (!this.active) return
    await this.platform.refresh()
    this.sync()
  }
  stop() {
    this.active = false
    this.lifetime++
    this.cleanup.forEach((fn) => fn())
    this.cleanup = []
    this.platform.stop()
  }
  get ready() {
    return this.state.device !== null && this.state.connection.state === "connected" && this.state.connection.ready
  }
  private async invoke<K extends CommandName>(name: K, payload: CommandPayload<K>) {
    const result = await this.platform.execute<K>(name, payload)
    if (!result.ok)
      throw new LocalHostError(
        result.error.code === "aios.error.storage"
          ? this.copy.storageFailed
          : ["aios.error.not_connected", "aios.error.not_ready"].includes(result.error.code)
          ? this.copy.connectFirst
          : this.copy.failed,
        result.error.code,
      )
    return result.value
  }
  private async run(phase: Phase, action: (current: () => boolean) => Promise<void>) {
    if (!this.active || this.state.phase !== "idle") return false
    const lifetime = this.lifetime
    this.publish({phase, error: "", errorCode: undefined})
    try {
      await action(() => this.active && lifetime === this.lifetime)
      if (!this.active || lifetime !== this.lifetime) return false
      this.sync()
      return true
    } catch (error) {
      if (this.active && lifetime === this.lifetime)
        this.publish({error: error instanceof LocalHostError ? error.message : this.copy.failed,
          errorCode: error instanceof LocalHostError ? error.code : undefined})
      return false
    } finally {
      if (this.active && lifetime === this.lifetime) this.publish({phase: "idle"})
    }
  }
  search(profile: Device["profile"]) {
    return this.run("scanning", async (current) => {
      this.publish({candidates: [], searched: false})
      const events = await this.invoke("aios.discovery.start", {profile})
      if (!current()) return
      await this.invoke("aios.discovery.stop", {})
      if (!current()) return
      this.publish({
        candidates: events.flatMap((event) => (event.name === "aios.device.discovered" ? [event.payload] : [])),
        searched: true,
      })
    })
  }
  pair(device: Device) {
    return this.run("connecting", async (current) => {
      await this.invoke("aios.device.pair", {device})
      if (!current()) return
      this.publish({candidates: [], searched: false})
    })
  }
  reconnect() {
    return this.run("connecting", async () => {
      await this.invoke("aios.device.reconnect", {})
    })
  }
  disconnect() {
    return this.run("disconnecting", async () => {
      await this.invoke("aios.device.disconnect", {})
    })
  }
  forget() {
    return this.run("forgetting", async (current) => {
      await this.invoke("aios.device.forget", {})
      if (!current()) return
      this.publish({output: "", events: [], candidates: [], searched: false})
    })
  }
  async simulateButton() {
    if (!this.active) return false
    const lifetime = this.lifetime
    try { await this.platform.refresh() } catch {
      if (this.active && lifetime === this.lifetime) this.publish({error: this.copy.failed})
      return false
    }
    if (!this.active || lifetime !== this.lifetime) return false
    const result = this.platform.simulateInput()
    if (!result.ok) {
      this.publish({error: this.copy.connectFirst})
      return false
    }
    return this.inputTask
  }
  private append(kind: HostEvent["kind"], text: string, simulated: boolean) {
    const event = {id: ++this.eventId, kind, text, simulated}
    this.publish({events: [event, ...this.state.events].slice(0, 8)})
    console.info("AIOS_HOST_EVENT " + JSON.stringify(event))
  }
  private receiveInput(event: Extract<Event, {name: "aios.input.action"}>) {
    return this.run("sending", async (current) => {
      await this.platform.refresh()
      if (!current()) return
      this.sync()
      if (!this.ready) throw new LocalHostError(this.copy.connectFirst)
      const action = event.payload
      this.append(
        "input",
        action.simulated ? this.copy.input : `${this.copy.realInput}: ${action.control_id}`,
        action.simulated,
      )
      if (this.state.device?.profile === "aios.device.simulator" && action.action === "activate") {
        const replies = await this.invoke("aios.display.present", {text: this.copy.response})
        if (!current()) return
        if (replies.some((reply) => reply.name === "aios.display.accepted")) {
          this.publish({output: this.copy.response})
          this.append("output", this.copy.sent, true)
        }
      }
    })
  }
}
class LocalHostError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}
