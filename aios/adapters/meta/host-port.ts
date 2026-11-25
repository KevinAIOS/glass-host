import {
  createCapabilityCatalog,
  platformError,
  COMMAND_CAPABILITIES,
  type Command,
  type Device,
  type Permission,
  type Result,
} from "../../packages/glass-contract/src/index.js"
import type {PlatformPort, PlatformSnapshot, EventBody, KnownDevice} from "../../platform/facade"
import {isReleaseCommand} from "../../platform/facade"
import type {MetaMediaController} from "./media-controller"
import type {MediaAsset, MediaStore} from "../../platform/media-store"
import {assessMetaFirmware} from "./firmware-policy"

const batteryLevel = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null

export type MetaState = {
  registered: boolean
  sdkVersion: string
  selected: string | null
  cameraPermission: boolean
  devices: {id: string; name: string; available: boolean; firmware: string; compatibility: string; battery?: number | null; charging?: boolean | null}[]
}
export interface MetaDevice {
  start(): Promise<void>
  snapshot(): Promise<MetaState>
  select(id: string | null): Promise<void>
  register(): Promise<void>
  cancel(owner: string | null): Promise<void>
  warmup(owner: string, ms: number, signal?: AbortSignal, requestedFps?: number): Promise<void>
  addListener(name: "change", fn: () => void): {remove(): void}
  /** Re-attach to the SDK without a restart: re-subscribe its flows and lease the selected link again. */
  reattach?(): Promise<boolean>
}
/**
 * The one pairing slot the Host persists. Meta AI owns Bluetooth pairing; AIOS only
 * records which of its glasses were selected here, so a second pair survives a
 * restart. A legacy value is the bare selected identifier.
 */
export type MetaKnownDevice = {id: string; name: string}
export type MetaPairingRecord = {selected: string | null; known: MetaKnownDevice[]}
export function parseMetaPairing(raw: string | null): MetaPairingRecord {
  if (!raw) return {selected: null, known: []}
  if (!raw.startsWith("{")) return {selected: raw, known: [{id: raw, name: ""}]}
  try {
    const value = JSON.parse(raw) as {selected?: unknown; known?: unknown}
    const known = (Array.isArray(value.known) ? value.known : []).flatMap((k: unknown) =>
      k && typeof k === "object" && typeof (k as MetaKnownDevice).id === "string" && (k as MetaKnownDevice).id
        ? [{id: (k as MetaKnownDevice).id, name: typeof (k as MetaKnownDevice).name === "string" ? (k as MetaKnownDevice).name : ""}]
        : [])
    const selected = typeof value.selected === "string" && value.selected ? value.selected : null
    if (selected && !known.some((k) => k.id === selected)) known.push({id: selected, name: ""})
    return {selected, known}
  } catch {
    return {selected: null, known: []}
  }
}
export function encodeMetaPairing(record: MetaPairingRecord): string | null {
  return record.selected === null && record.known.length === 0 ? null : JSON.stringify(record)
}
export interface MetaAudio {
  configure(enabled: boolean, encoding: "pcm_s16le" | "lc3"): void
  listen(emit: (event: EventBody) => void): () => void
}
const supported = new Set([
  "aios.link",
  "aios.ready",
  "aios.scan-pair",
  "aios.connection-lifecycle",
  "aios.photo",
  "aios.gallery",
  "aios.status",
])
export const metaApiLimits = {
  input: "Physical button and touch events are not available through this AIOS Meta integration",
  display: "Ray-Ban Meta Gen1 has no display",
  microphone: "AIOS currently uses Android Bluetooth audio; DAT camera audio is not wired into the Meta host",
  speaker: "Speaker routing is managed by Android Bluetooth audio",
  video: "Phone-owned H.264 recording is currently silent on Meta glasses",
  stream: "RTMP, SRT and WHIP publication is currently silent; captureAudio=true is unsupported by the Meta host",
  wifi: "Link selection is SDK-managed; AIOS does not manage Wi-Fi credentials or BLE fallback",
  led: "Privacy indicator is firmware-managed and has no public override",
  ota: "Firmware update is owned by Meta AI; AIOS cannot flash this device",
  gallery: "AIOS-owned captures only; Meta AI gallery import is unavailable through this integration",
  imu: "IMU samples are unavailable through this integration",
} as const
const reference = (a: MediaAsset) => ({
  kind: "aios.media.reference" as const,
  id: a.id,
  mime_type: a.mime_type,
  uri: a.uri,
  bytes: a.bytes,
  width: a.width,
  height: a.height,
})

/** Maps only implemented public DAT operations; unsupported firmware controls never fall through to Mentra. */
export class MetaHostPort implements PlatformPort {
  private stopping: Promise<void> = Promise.resolve()
  private lifecycle = 0
  private active = false
  private reattaching?: {epoch: number; id: string; task: Promise<boolean>}
  private microphoneEnabled = false
  private microphoneEncoding: "pcm_s16le" | "lc3" = "pcm_s16le"
  private selected: string | null = null
  private known: MetaKnownDevice[] = []
  private connected = false
  private statusChanged?: () => void
  private candidates = new Map<string, string>()
  constructor(
    private sdk: MetaDevice,
    private media: MediaStore,
    private storage: {load(): string | null; save(id: string | null): void},
    private permissions: () => Permission[],
    private takePhoto: (owner: string, request: string, hd: boolean) => Promise<MediaAsset>,
    private audio?: MetaAudio,
    private publisher?: MetaMediaController,
  ) {}
  private supports(id: string) { return supported.has(id) || (id === "aios.microphone" && !!this.audio) || (["aios.video", "aios.stream"].includes(id) && !!this.publisher) }
  private stopMicrophone() {
    this.microphoneEnabled = false
    this.audio?.configure(false, "pcm_s16le")
  }
  async start() {
    if (this.active) return
    this.active = true
    const epoch = ++this.lifecycle
    const live = () => this.active && this.lifecycle === epoch
    try {
      await this.stopping
      if (!live()) return
      await this.sdk.start()
      if (!live()) return
      await this.media.start()
      if (!live()) return
      const record = parseMetaPairing(this.storage.load())
      this.selected = record.selected
      this.known = record.known
      if (this.selected) {
        const id = this.selected
        await this.sdk.select(id)
        if (!live() || this.selected !== id) return
        this.connected = true
        // Restoring a remembered pairing must reacquire its DAT lease after stop selected null.
        // Native reattach is bounded (8 s); never put that wait on voice/Host startup.
        void this.reattachSelected(epoch, id).catch(error => {
          if (live() && this.selected === id) console.warn("AIOS_META_REATTACH_FAILED", String(error))
        })
      }
      this.statusChanged?.()
    } catch (error) {
      if (live()) this.active = false
      throw error
    }
  }
  private reattachSelected(epoch: number, id: string): Promise<boolean> {
    const live = () => this.active && this.lifecycle === epoch && this.selected === id && this.connected
    if (!live() || !this.sdk.reattach) return Promise.resolve(false)
    const pending = this.reattaching
    if (pending) {
      if (pending.epoch === epoch && pending.id === id) return pending.task
      // One native attempt at a time. An obsolete continuation cannot reconnect after pause.
      return pending.task.catch(() => false).then(() => live() ? this.reattachSelected(epoch, id) : false)
    }
    const attempt = {epoch, id, task: Promise.resolve(false)}
    attempt.task = Promise.resolve().then(() => live() ? this.sdk.reattach!() : false).then(result => {
      if (!live()) return false
      this.statusChanged?.()
      return result
    }).finally(() => {if (this.reattaching === attempt) this.reattaching = undefined})
    this.reattaching = attempt
    return attempt.task
  }
  stop() {
    this.active = false
    this.lifecycle++
    this.microphoneEnabled = false
    this.connected = false
    const cleanup = async () => {
      try { await this.releaseMedia(true) } finally { await this.sdk.select(null) }
    }
    this.stopping = this.stopping.then(cleanup, cleanup)
    void this.stopping.catch(error => console.warn("AIOS_META_STOP_FAILED", String(error)))
    return this.stopping
  }
  async foreground() {
    /* SDK owns the paired link; foreground does not restart an active camera. */
  }
  private persist() {
    this.storage.save(encodeMetaPairing({selected: this.selected, known: this.known}))
  }
  savedDevices(): KnownDevice[] {
    return parseMetaPairing(this.storage.load()).known.map(k => ({
      id: `meta-${k.id}`, name: k.name || "Ray-Ban Meta", profile: "aios.device.meta-rayban",
      available: false, battery: null, charging: null,
    }))
  }
  private remember(id: string, name: string) {
    const index = this.known.findIndex((k) => k.id === id)
    if (index < 0) this.known.push({id, name})
    else if (name) this.known[index] = {id, name}
  }
  /** Public ids are `meta-<DAT id>`; a known pair may be selected again without a new discovery. */
  private nativeId(publicId: string) {
    return this.candidates.get(publicId) ?? this.known.find((k) => `meta-${k.id}` === publicId)?.id
  }
  private knownDevices(state: MetaState): KnownDevice[] {
    return this.known.map((k) => {
      const live = state.devices.find((d) => d.id === k.id)
      return {
        id: `meta-${k.id}`,
        name: live?.name ?? (k.name || "Ray-Ban Meta"),
        profile: "aios.device.meta-rayban" as const,
        available: !!live?.available,
        battery: live?.available ? batteryLevel(live.battery) : null,
        charging: live?.available ? live.charging ?? null : null,
      }
    })
  }
  async snapshot(): Promise<PlatformSnapshot> {
    const state = await this.sdk.snapshot()
    const selected = state.devices.find((d) => d.id === this.selected)
    const firmwareReady = selected ? assessMetaFirmware(state.sdkVersion, selected.firmware, selected.compatibility).canCapture : false
    const ready = !!(this.connected && state.registered && state.selected === this.selected && selected?.available &&
      firmwareReady)
    const linkReason = !state.registered ? "meta-authorization" as const
      : this.selected && !selected?.available ? "meta-unavailable" as const
      : selected && !firmwareReady ? "firmware-incompatible" as const
      : undefined
    if (this.microphoneEnabled && (!ready || !this.permissions().some(p => p.id === "aios.permission.microphone" && p.state === "granted"))) this.stopMicrophone()
    return {
      device: this.selected
        ? {id: `meta-${this.selected}`, name: selected?.name ?? (this.known.find((k) => k.id === this.selected)?.name || "Ray-Ban Meta"), profile: "aios.device.meta-rayban"}
        : null,
      connection: ready ? {state: "connected", ready: true} : {state: "disconnected"},
      linkReason,
      known: this.knownDevices(state),
      permissions: this.permissions(),
      capabilities: createCapabilityCatalog().map((c) => ({
        ...c,
        declaration: this.supports(c.id) ? "supported" : "unsupported",
        validation: "software",
        availability:
          this.supports(c.id) && ready && (!["aios.photo", "aios.video", "aios.stream"].includes(c.id) || state.cameraPermission)
            ? "available"
            : "unavailable",
      })),
    }
  }
  listen(emit: (body: EventBody) => void, changed: () => void, _reset: () => void) {
    let active = true
    let statusGeneration = 0
    const publishStatus = async () => {
      const generation = ++statusGeneration
      const state = await this.sdk.snapshot()
      if (!active || generation !== statusGeneration) return
      const selected = state.devices.find((device) => device.id === this.selected)
      const connection = (await this.snapshot()).connection
      if (!active || generation !== statusGeneration) return
      emit({name: "aios.status.snapshot", payload: {
        connection,
        battery_percent: connection.state === "connected" ? batteryLevel(selected?.battery) : null,
        charging: connection.state === "connected" ? selected?.charging ?? null : null,
        signal_dbm: null,
      }})
    }
    const sub = this.sdk.addListener("change", () => {
      changed()
      void publishStatus().catch(() => {})
    })
    this.statusChanged = () => { void publishStatus().catch(() => {}) }
    const audio = this.audio?.listen(event => {
      if (event.name === "aios.microphone.frame" && event.payload.encoding !== this.microphoneEncoding) return
      if (this.connected && this.microphoneEnabled && this.permissions().some(p => p.id === "aios.permission.microphone" && p.state === "granted")) emit(event)
    })
    return () => { active = false; this.statusChanged = undefined; sub.remove(); audio?.() }
  }
  simulateInput(): Result<EventBody> {
    return {ok: false, error: platformError("aios.error.unsupported_operation")}
  }
  async execute(command: Command): Promise<Result<EventBody[]>> {
    try {
      const capability = COMMAND_CAPABILITIES[command.name]
      if (!this.supports(capability)) return {ok: false, error: platformError("aios.error.unsupported_capability")}
      const declared = createCapabilityCatalog().find((c) => c.id === capability)!
      const release = isReleaseCommand(command.name, command.payload)
      if (
        !release && declared.permissions.some(
          (id) => !this.permissions().some((p) => p.id === id && p.scope === "host" && p.state === "granted"),
        )
      )
        return {ok: false, error: platformError("aios.error.permission_denied")}
      if (["aios.photo.capture", "aios.photo.warmup", "aios.video.start", "aios.stream.start"].includes(command.name) &&
          (await this.snapshot()).connection.state !== "connected") throw new Error("NOT_CONNECTED")
      const events: EventBody[] = []
      switch (command.name) {
        case "aios.microphone.configure":
          if (command.payload.source !== "device") return {ok: false, error: platformError("aios.error.unsupported_operation")}
          if (command.payload.enabled && (await this.snapshot()).connection.state !== "connected") throw new Error("NOT_CONNECTED")
          this.microphoneEnabled = command.payload.enabled
          this.microphoneEncoding = command.payload.encoding
          this.audio!.configure(command.payload.enabled, command.payload.encoding)
          break
        case "aios.discovery.start": {
          const state = await this.sdk.snapshot()
          this.candidates.clear()
          if (!state.registered) {
            await this.sdk.register()
            return {ok: false, error: platformError("aios.error.not_ready")}
          }
          for (const d of state.devices) {
            const device: Device = {id: `meta-${d.id}`, name: d.name, profile: "aios.device.meta-rayban"}
            this.candidates.set(device.id, d.id)
            events.push({name: "aios.device.discovered", payload: device})
          }
          break
        }
        case "aios.device.cancel":
          await this.releaseMedia(true)
          break
        case "aios.discovery.stop":
          break
        case "aios.device.pair": {
          const id = this.nativeId(command.payload.device.id)
          if (!id || command.payload.device.profile !== "aios.device.meta-rayban") throw new Error("INVALID_DEVICE")
          if (this.selected && this.selected !== id) {
            // Switching pairs: release the current one before the SDK selects the next.
            this.connected = false
            await this.releaseMedia(true)
          }
          await this.sdk.select(id)
          this.selected = id
          this.connected = true
          this.remember(id, command.payload.device.name)
          this.persist()
          this.statusChanged?.()
          break
        }
        case "aios.device.reconnect": {
          if (!this.selected || !this.active) throw new Error("NOT_CONNECTED")
          const epoch = this.lifecycle, id = this.selected
          await this.sdk.select(id)
          if (!this.active || epoch !== this.lifecycle || this.selected !== id) throw new Error("CANCELLED")
          this.connected = true
          // Explicit reconnect shares the same bounded native attempt as saved-pair restoration.
          await this.reattachSelected(epoch, id)
          if (!this.active || epoch !== this.lifecycle || this.selected !== id) throw new Error("CANCELLED")
          this.statusChanged?.()
          break
        }
        case "aios.device.disconnect":
          this.connected = false
          try { await this.releaseMedia(true) } finally { await this.sdk.select(null) }
          this.statusChanged?.()
          break
        case "aios.device.forget":
          this.connected = false
          try { await this.releaseMedia(true) } finally { await this.sdk.select(null) }
          this.known = this.known.filter((k) => k.id !== this.selected)
          this.selected = null
          this.persist()
          this.statusChanged?.()
          break
        case "aios.video.defaults":
          this.publisher!.configure(command.payload)
          break
        case "aios.video.duration":
          this.publisher!.configure({maxDurationMs: command.payload.minutes * 60000})
          break
        case "aios.video.start": {
          const p = command.payload
          if (!p.sound) throw new Error("UNSUPPORTED_OPERATION")
          await this.publisher!.start("aios.glass.host", p.recording_id, {kind: "recording", captureAudio: false, width: p.width, height: p.height, fps: p.fps})
          events.push({name: "aios.video.state", payload: {state: "recording", recording_id: p.recording_id}})
          break
        }
        case "aios.video.stop": {
          await this.publisher!.stop("aios.glass.host", command.payload.recording_id)
          events.push({name: "aios.video.state", payload: {state: "stopped", recording_id: command.payload.recording_id}})
          break
        }
        case "aios.video.inspect": {
          const state = this.publisher!.snapshot()
          events.push({name: "aios.video.state", payload: {state: state.state === "recording" ? "recording" : "stopped", duration_ms: state.durationMs}})
          break
        }
        case "aios.stream.start": {
          const p = command.payload
          if (p.capture_audio && !this.permissions().some(p => p.id === "aios.permission.microphone" && p.state === "granted")) throw new Error("PERMISSION_DENIED")
          await this.publisher!.start("aios.glass.host", `stream-${command.correlation_id}`, {kind: "stream", destination: p.destination, captureAudio: p.capture_audio, width: p.width, height: p.height, fps: p.fps})
          events.push({name: "aios.stream.state", payload: {state: "streaming"}})
          break
        }
        case "aios.stream.stop":
          await this.publisher!.stop("aios.glass.host")
          events.push({name: "aios.stream.state", payload: {state: "stopped"}})
          break
        case "aios.photo.capture": {
          if (!this.connected || !this.selected) throw new Error("NOT_CONNECTED")
          const p = command.payload
          if (
            (p.transfer !== undefined && p.transfer !== "auto") ||
            p.compression !== "none" ||
            !p.sound ||
            [
              p.exposure_ns,
              p.iso,
              p.exposure_divisor,
              p.iso_cap,
              p.noise_reduction,
              p.edge_enhancement,
              p.zsl,
              p.mfnr,
              p.digital_gain,
              p.analog_gain,
            ].some((v) => v !== undefined)
          )
            return {ok: false, error: platformError("aios.error.unsupported_operation")}
          const asset = await this.takePhoto(
            "aios.glass.host",
            `${command.device_session}-${command.generation}-${command.correlation_id}`,
            p.size === "max" || p.mode === "text",
          )
          events.push({name: "aios.photo.result", payload: reference(asset)})
          break
        }
        case "aios.photo.warmup":
          await this.sdk.warmup("aios.glass.host", command.payload.duration_ms)
          break
        case "aios.photo.warmup-stop":
          await this.sdk.cancel("aios.glass.host")
          break
        case "aios.gallery.list":
        case "aios.gallery.sync":
          events.push({name: "aios.gallery.assets", payload: {assets: (await this.media.list()).map(reference)}})
          break
        case "aios.gallery.inspect": {
          const assets = await this.media.list()
          events.push({
            name: "aios.gallery.state",
            payload: {
              photos: assets.filter(a => a.mime_type === "image/jpeg").length,
              videos: assets.filter(a => a.mime_type === "video/mp4").length,
              bytes: assets.reduce((n, a) => n + a.bytes, 0),
              total: assets.length,
              camera_busy: this.publisher ? ["recording", "streaming", "starting"].includes(this.publisher.snapshot().state) : false,
            },
          })
          break
        }
        case "aios.gallery.cancel":
          await this.media.cancelDelivery()
          break
        case "aios.status.inspect": {
          const state = await this.snapshot()
          const native = await this.sdk.snapshot()
          const selected = native.devices.find((device) => device.id === this.selected)
          events.push({
            name: "aios.status.snapshot",
            payload: {connection: state.connection, battery_percent: state.connection.state === "connected" ? batteryLevel(selected?.battery) : null, charging: state.connection.state === "connected" ? selected?.charging ?? null : null, signal_dbm: null},
          })
          break
        }
        case "aios.version.inspect": {
          const state = await this.sdk.snapshot()
          events.push({
            name: "aios.version.state",
            payload: {
              os_version: state.devices.find((d) => d.id === this.selected)?.firmware ?? "unknown",
              bridge_version: "Meta DAT " + state.sdkVersion,
              radio_version: "unavailable",
              processor_version: "unavailable",
              build: "unavailable",
            },
          })
          break
        }
        case "aios.link.inspect":
          events.push({
            name: "aios.link.state",
            payload: {connected: (await this.snapshot()).connection.state === "connected"},
          })
          break
        case "aios.ready.inspect":
          events.push({
            name: "aios.ready.state",
            payload: {ready: (await this.snapshot()).connection.state === "connected"},
          })
          break
        default:
          return {ok: false, error: platformError("aios.error.unsupported_operation")}
      }
      return {ok: true, value: events}
    } catch (error) {
      const code = error instanceof Error ? error.message : "INTERNAL"
      return {
        ok: false,
        error: platformError(
          code.includes("UNSUPPORTED")
            ? "aios.error.unsupported_operation"
            : code.includes("PERMISSION")
            ? "aios.error.permission_denied"
            : code.includes("BUSY")
            ? "aios.error.busy"
            : code.includes("CANCEL")
            ? "aios.error.cancelled"
            : code.includes("CONNECTED")
            ? "aios.error.not_connected"
            : code.includes("STORAGE")
            ? "aios.error.storage"
            : "aios.error.transport",
          command.correlation_id,
        ),
      }
    }
  }
  private async releaseMedia(stopAudio = false) {
    // Invoke each release independently: a synchronous native bridge exception must
    // not skip the camera, publisher, or durable capture cancellation.
    const releases = [
      () => { if (stopAudio) this.stopMicrophone() },
      () => this.publisher?.cancel(),
      () => this.media.cancelCaptures(),
      () => this.sdk.cancel(null),
    ]
    const results = await Promise.allSettled(releases.map(release => Promise.resolve().then(release)))
    for (const result of results) if (result.status === "rejected") throw result.reason
  }
}
