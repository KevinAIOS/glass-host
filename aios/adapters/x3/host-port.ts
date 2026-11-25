import {COMMAND_CAPABILITIES, createCapabilityCatalog, platformError, type Command, type Device, type ErrorCode, type Permission, type Result} from "../../packages/glass-contract/src/index.js"
import {isReleaseCommand, type EventBody, type KnownDevice, type PlatformPort, type PlatformSnapshot} from "../../platform/facade"
import type {MediaAsset} from "../../platform/media-store"
import {parseX3Snapshot, type X3Snapshot} from "./snapshot"
import {X3Error, type Json, type JsonObject} from "./wire"

export type X3Candidate = {id: string; name: string}
/** BLE identity and bridge installation identity are distinct; retain both across restarts. */
export type X3Pairing = X3Candidate & {nativeId?: string}
export interface X3DeviceControl {
  start(): Promise<void>
  stop(): Promise<void>
  /** Bounded discovery; cancellation must stop its native scan. Never bonds implicitly. */
  discover(signal: AbortSignal): Promise<X3Candidate[]>
  /** Explicit selected peer only. Cancellation must close connecting GATT/session resources. */
  connect(candidate: X3Candidate, signal: AbortSignal): Promise<X3Snapshot>
  disconnect(): Promise<void>
  forget(candidate: X3Candidate): Promise<void>
  request(op: "snapshot" | "display.text" | "display.clear", payload: JsonObject, signal: AbortSignal): Promise<Json>
  /** Loss includes native disconnect, protocol failure and session timeout. */
  listenLost(listener: () => void): () => void
}
export interface X3HostOptions {
  storage: {load(): X3Pairing | null; save(pairing: X3Pairing | null): void}
  permissions(): Permission[]
  /** Use saveX3Photo: observe signal/current identity and clean newly-created cancelled assets.
   * Never delete an earlier idempotent result. The returned device_id is the bridge UUID. */
  capture(owner: string, request: string, signal: AbortSignal): Promise<MediaAsset>
}
const profile = "aios.device.rayneo-x3-pro" as const
const bookkeeping = new Set(["aios.link", "aios.ready", "aios.scan-pair", "aios.connection-lifecycle", "aios.status"])
const publicDevice = (candidate: X3Candidate): Device => ({id: `x3-${candidate.id}`, name: candidate.name, profile})
const failure = (code: ErrorCode): Result<EventBody[]> => ({ok: false, error: platformError(code)})
const errors: Record<string, ErrorCode> = {
  cancelled: "aios.error.cancelled", device_changed: "aios.error.stale_session",
  disconnected: "aios.error.not_connected", not_ready: "aios.error.not_ready",
  permission_denied: "aios.error.permission_denied", bond_required: "aios.error.permission_denied",
  busy: "aios.error.busy", timeout: "aios.error.timeout", write_timeout: "aios.error.timeout",
  transport_timeout: "aios.error.timeout", transport_error: "aios.error.transport",
  unsupported_operation: "aios.error.unsupported_operation", invalid_payload: "aios.error.invalid_payload",
}

/** Phone Host remains the application runtime. This port owns only X3 control/one-shot media.
 * Waiters: discovery/connect use bounded native/session deadlines; photo also awaits MediaStore.
 * snapshot is cached and never blocks foreground interaction on a BLE status refresh. One operation
 * is admitted at a time; releases abort it immediately rather than queue behind media. No background
 * scan/reconnect, audio capture, scene renderer or automatic photo is started here. */
export class X3HostPort implements PlatformPort {
  private active = false
  private generation = 0
  private selected: X3Pairing | null = null
  private state: X3Snapshot | null = null
  private candidates = new Map<string, X3Candidate>()
  private operation?: AbortController
  private detach = () => {}
  private changed = () => {}
  private stopping: Promise<void> = Promise.resolve()
  constructor(private control: X3DeviceControl, private options: X3HostOptions) {}
  savedDevices(): KnownDevice[] {
    const saved = this.options.storage.load()
    return saved ? [{...publicDevice(saved), available: false, battery: null, charging: null}] : []
  }
  async start() {
    if (this.active) return
    this.active = true
    const generation = ++this.generation
    try {
      await this.stopping
      if (!this.live(generation)) return
      await this.control.start()
      if (!this.live(generation)) return
      const saved = this.options.storage.load()
      this.selected = saved ? {...saved} : null
      this.detach = this.control.listenLost(() => {
        // Explicit disconnect already cleared state; it must not cancel the reconnect that follows.
        if (this.state) {this.invalidate(); this.changed()}
      })
      this.changed()
    } catch (error) {
      if (this.live(generation)) {this.active = false; this.invalidate()}
      throw error
    }
  }
  stop(): Promise<void> {
    this.active = false
    this.invalidate()
    this.detach(); this.detach = () => {}
    this.candidates.clear()
    const cleanup = () => this.control.stop()
    this.stopping = this.stopping.then(cleanup, cleanup)
    // Keep cleanup failure observable to callers that await stop, without an unhandled rejection.
    void this.stopping.catch(() => {})
    return this.stopping
  }
  private invalidate() {
    this.generation++
    this.operation?.abort()
    this.state = null
  }
  private live(generation: number) {return this.active && generation === this.generation}
  private supported(id: string) {
    return bookkeeping.has(id) || (id === "aios.photo" && this.state?.capabilities.camera === true) ||
      (id === "aios.display" && this.state?.capabilities.displayText === true)
  }
  async snapshot(): Promise<PlatformSnapshot> {
    const ready = this.active && this.state !== null
    const permissions = this.options.permissions().map(p => ({...p}))
    return {
      device: this.selected ? publicDevice(this.selected) : null,
      connection: ready ? {state: "connected", ready: true} : {state: "disconnected"},
      permissions,
      capabilities: createCapabilityCatalog().map(c => ({...c,
        declaration: this.supported(c.id) ? "supported" : "unsupported", validation: "software",
        availability: ready && this.supported(c.id) && c.permissions.every(id =>
          permissions.some(p => p.id === id && p.scope === "host" && p.state === "granted")) ? "available" : "unavailable",
      })),
    }
  }
  listen(_emit: (event: EventBody) => void, changed: () => void, _reset: () => void) {
    this.changed = changed
    return () => {if (this.changed === changed) this.changed = () => {}}
  }
  simulateInput(): Result<EventBody> {return {ok: false, error: platformError("aios.error.unsupported_operation")}}
  async execute(command: Command): Promise<Result<EventBody[]>> {
    if (!this.active) return failure("aios.error.not_ready")
    const release = isReleaseCommand(command.name, command.payload)
    const capability = COMMAND_CAPABILITIES[command.name]
    if (!this.supported(capability)) return failure("aios.error.unsupported_capability")
    const required = createCapabilityCatalog().find(c => c.id === capability)!.permissions
    const allowed = () => required.every(id => this.options.permissions().some(p => p.id === id && p.scope === "host" && p.state === "granted"))
    if (!release && !allowed()) return failure("aios.error.permission_denied")
    if (this.operation && !release) return failure("aios.error.busy")
    if (release) this.operation?.abort()
    const operation = new AbortController()
    this.operation = operation
    const generation = this.generation
    const check = () => {
      if (!this.live(generation) || operation.signal.aborted) throw new X3Error("cancelled")
      if (!release && !allowed()) throw new X3Error("permission_denied")
    }
    try {
      const events: EventBody[] = []
      switch (command.name) {
        case "aios.discovery.start": {
          if (command.payload.profile !== profile) return failure("aios.error.unsupported_capability")
          this.candidates.clear()
          const candidates = await this.control.discover(operation.signal)
          check()
          for (const candidate of candidates) {
            if (!candidate.id || !candidate.name) continue
            this.candidates.set(`x3-${candidate.id}`, {...candidate})
            events.push({name: "aios.device.discovered", payload: publicDevice(candidate)})
          }
          break
        }
        case "aios.device.pair":
        case "aios.device.reconnect": {
          const requested = command.name === "aios.device.pair" ? command.payload.device : undefined
          if (requested && requested.profile !== profile) return failure("aios.error.invalid_payload")
          const candidate = requested
            ? this.candidates.get(requested.id) ?? (this.selected && publicDevice(this.selected).id === requested.id ? this.selected : null)
            : this.selected
          if (!candidate) return failure("aios.error.invalid_payload")
          const expected = this.selected?.id === candidate.id ? this.selected.nativeId : undefined
          this.state = null
          await this.control.disconnect(); check()
          const raw = await this.control.connect(candidate, operation.signal)
          let connected: X3Snapshot
          try {connected = parseX3Snapshot(raw)} catch (error) {await this.control.disconnect(); throw error}
          check()
          if (expected && connected.device.id !== expected) {
            await this.control.disconnect()
            throw new X3Error("device_changed")
          }
          const pairing = {...candidate, nativeId: connected.device.id}
          try {this.options.storage.save(pairing)} catch (error) {await this.control.disconnect(); throw error}
          this.selected = pairing
          this.state = connected
          break
        }
        case "aios.discovery.stop":
          // The Host ends scanning before presenting candidates. Keep this batch so
          // its subsequent explicit pair command can still resolve the selected peer.
          break
        case "aios.device.cancel":
        case "aios.device.disconnect":
        case "aios.device.forget": {
          this.state = null
          await this.control.disconnect()
          check()
          if (command.name === "aios.device.forget") {
            if (this.selected) await this.control.forget(this.selected)
            check()
            this.options.storage.save(null)
            this.selected = null
            this.candidates.clear()
          }
          break
        }
        case "aios.link.inspect": events.push({name: "aios.link.state", payload: {connected: this.state !== null}}); break
        case "aios.ready.inspect": events.push({name: "aios.ready.state", payload: {ready: this.state !== null}}); break
        case "aios.status.inspect": {
          if (this.state) {
            const value = parseX3Snapshot(await this.control.request("snapshot", {}, operation.signal))
            check()
            if (value.device.id !== this.selected?.nativeId) {
              this.state = null
              await this.control.disconnect()
              throw new X3Error("device_changed")
            }
            this.state = value
          }
          events.push({name: "aios.status.snapshot", payload: {connection: (await this.snapshot()).connection,
            battery_percent: null, charging: null, signal_dbm: null}})
          break
        }
        case "aios.display.present":
        case "aios.display.clear": {
          if (!this.state) return failure("aios.error.not_connected")
          if (command.name === "aios.display.present" && (command.payload.text.length > 4000 ||
            [command.payload.x, command.payload.y, command.payload.font_size].some(v => v !== undefined)))
            return failure("aios.error.unsupported_operation")
          const value = await this.control.request(command.name === "aios.display.present" ? "display.text" : "display.clear",
            command.name === "aios.display.present" ? {text: command.payload.text} : {}, operation.signal)
          check()
          if (!value || typeof value !== "object" || Array.isArray(value) || value.submitted !== true)
            throw new X3Error("invalid_payload")
          events.push({name: "aios.display.accepted", payload: {delivery: "accepted", simulated: false}})
          break
        }
        case "aios.photo.capture": {
          if (!this.state) return failure("aios.error.not_connected")
          const p = command.payload
          // Bridge v1 does not implement a requested shutter sound. Do not acknowledge sound:true.
          // Firmware/privacy indicators are outside this flag and remain device acceptance work.
          if (p.size !== "medium" || !p.save || p.sound || p.compression !== "none" ||
            (p.mode !== undefined && p.mode !== "photo") || (p.transfer !== undefined && p.transfer !== "auto") ||
            [p.exposure_ns, p.iso, p.exposure_divisor, p.iso_cap, p.noise_reduction, p.edge_enhancement,
              p.zsl, p.mfnr, p.digital_gain, p.analog_gain].some(v => v !== undefined))
            return failure("aios.error.unsupported_operation")
          const nativeId = this.state.device.id
          const owner = "aios.glass.host", request = `${command.device_session}-${command.generation}-${command.correlation_id}`
          const asset = await this.options.capture(owner, request, operation.signal)
          check()
          if (asset.device_id !== nativeId || asset.owner !== owner || asset.request_key !== request || asset.deleted)
            throw new X3Error("device_changed")
          events.push({name: "aios.photo.result", payload: {kind: "aios.media.reference", id: asset.id,
            mime_type: asset.mime_type, uri: asset.uri, bytes: asset.bytes, width: asset.width, height: asset.height}})
          break
        }
        default: return failure("aios.error.unsupported_operation")
      }
      check()
      this.changed()
      return {ok: true, value: events}
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
      this.changed()
      return failure(errors[code] ?? "aios.error.internal")
    } finally {if (this.operation === operation) this.operation = undefined}
  }
}
