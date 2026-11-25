/**
 * The glasses as the Hub shows them: device card, pairing sheet, device page.
 * The phone knows the Bluetooth state better than the backend, so the device
 * card reads this gateway, not Home.device.
 *
 * FakeDeviceGateway walks the design's states (找到 / 找不到 / 电量低 / 连接中 /
 * 断开 / 重连 / 重连失败 / 没电 / 盒子里). ControllerDeviceGateway only calls the
 * existing GlassHostController and derives the Hub states from what it reports.
 */
import {useSyncExternalStore} from "react"
import type {Capability} from "./types"
import {batteryEmpty, batteryLevel, batterySeverity} from "./battery"

/**
 * connected / nearby / away / reconnecting / failed, plus the two drop reasons the
 * real gateway derives: battery (没电，已断开) and in-case (盒子里，已断开).
 */
export type GlassesPhase = "connected" | "nearby" | "away" | "reconnecting" | "failed" | "battery" | "in-case"
/** Who installs firmware: the Hub (adapter declares aios.ota supported) or the maker's companion app. */
export type FirmwareUpdateOwner = "hub" | "companion"
export type Glasses = {
  id: string
  name: string
  profile?: string
  maker?: string
  phase: GlassesPhase
  linkReason?: "meta-authorization" | "meta-unavailable" | "firmware-incompatible"
  battery?: number
  charging?: boolean
  remainingMinutes?: number
  /** Epoch ms of the last time it was connected (未连接 · 上次 14:20). */
  lastSeen?: number
  /** In the charging case while still linked (Ray-Ban Meta only charges there). */
  inCase?: boolean
  /** A paired pair that is not the one in use; select() switches to it. */
  standby?: boolean
  /** Being switched to: connecting, not recovering a dropped link. */
  switching?: boolean
  capabilities: Capability[]
  /** Missing means the Hub updates it (AIOS's own frames). */
  firmwareUpdate?: FirmwareUpdateOwner
  firmware?: string
  storageLeftGb?: number
  unimported?: number
}
export type Candidate = {id: string; name: string; profile?: string; maker?: string; /** Unknown until the glasses report it. */ battery?: number; charging?: boolean}

/** The maker's app that owns firmware for glasses the Hub cannot flash. */
export function companionApp(profile?: string) {
  return profile === "aios.device.meta-rayban" ? "Meta AI" : "眼镜厂商的 App"
}
/**
 * From the adapter's capability declarations: aios.ota supported → the Hub
 * installs firmware; unsupported → the companion app does. Without declarations
 * (the controller has not forwarded them) only Meta glasses are known to be
 * companion-updated.
 */
export function firmwareUpdateOwner(capabilities: {id: string; declaration: string}[] | undefined, profile?: string): FirmwareUpdateOwner {
  if (profile === "aios.device.rayneo-x3-pro") return "companion"
  const ota = capabilities?.find((c) => c.id === "aios.ota")
  if (ota) return ota.declaration === "supported" ? "hub" : "companion"
  return profile === "aios.device.meta-rayban" ? "companion" : "hub"
}
export type Pairing =
  | {step: "idle"}
  | {step: "searching" | "searching-long"}
  | {step: "found"; candidate: Candidate}
  | {step: "not-found"; reason?: "permission" | "authorization" | "scan" | "connect"}
  | {step: "low-battery"; candidate: Candidate}
  | {step: "connecting"; candidate: Candidate; progress: number}
export type DeviceSnapshot = {devices: Glasses[]; activeId?: string; pairing: Pairing; pairingProfile?: string; failNextReconnect?: boolean}
export type PairingProfile = "aios.device.meta-rayban" | "aios.device.rayneo-x3-pro"

export interface DeviceGateway {
  snapshot(): DeviceSnapshot
  subscribe(listener: () => void): () => void
  search(profile?: PairingProfile): void
  connect(candidate: Candidate): void
  cancelPairing(): void
  reconnect(id?: string): void
  disconnect(id?: string): void
  forget(id?: string): void
  select(id: string): void
}

const MIN = 60_000
const MIN_SEARCH_VISIBLE_MS = 900
export const g1Capabilities: Capability[] = ["camera", "microphone", "speaker", "display", "imu"]

export class FakeDeviceGateway implements DeviceGateway {
  private state: DeviceSnapshot
  private listeners = new Set<() => void>()
  private timers: ReturnType<typeof setTimeout>[] = []
  /** Scripted outcomes for the next search, so every design branch can be reached. */
  nextSearch: "found" | "not-found" | "low-battery" | "third-party" = "found"
  constructor(
    private now: () => number = () => Date.now(),
    initial: "connected" | "none" | "nearby" | "away" | "two" = "connected",
    private speed = 1,
  ) {
    this.state = {devices: [], pairing: {step: "idle"}}
    this.reset(initial)
  }
  reset(initial: "connected" | "none" | "nearby" | "away" | "two" | "battery" | "failed" = "connected") {
    this.timers.forEach(clearTimeout)
    const g1: Glasses = {
      id: "g1",
      name: "AIOS Glass G1",
      phase: "connected",
      battery: 82,
      remainingMinutes: 300,
      capabilities: g1Capabilities,
      firmware: "1.4.2",
      storageLeftGb: 12.4,
      unimported: 24,
      lastSeen: this.lastSeen(),
    }
    const lumen: Glasses = {
      id: "lumen",
      name: "Lumen Air",
      maker: "Lumen Labs",
      phase: "connected",
      battery: 64,
      remainingMinutes: 540,
      inCase: true,
      capabilities: ["microphone", "speaker", "display"],
      firmwareUpdate: "companion",
      firmware: "1.4.2",
    }
    const phase: Record<string, GlassesPhase> = {nearby: "nearby", away: "away", battery: "battery", failed: "failed"}
    this.state = {
      devices: initial === "none" ? [] : initial === "two" ? [g1, lumen] : [{...g1, phase: phase[initial] ?? "connected"}],
      activeId: initial === "none" ? undefined : "g1",
      pairing: {step: "idle"},
    }
    this.nextSearch = initial === "none" ? "found" : "third-party"
    this.emit()
  }
  private lastSeen() {
    const d = new Date(this.now())
    d.setHours(14, 20, 0, 0)
    return d.getTime() > this.now() ? d.getTime() - 24 * 60 * MIN : d.getTime()
  }
  snapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private emit(patch: Partial<DeviceSnapshot> = {}) {
    this.state = {...this.state, ...patch}
    this.listeners.forEach((l) => l())
  }
  private later(ms: number, fn: () => void) {
    this.timers.push(setTimeout(fn, ms / this.speed))
  }
  private patchDevice(id: string | undefined, patch: Partial<Glasses>) {
    const target = id ?? this.state.activeId
    this.emit({devices: this.state.devices.map((d) => (d.id === target ? {...d, ...patch} : d))})
  }
  search(profile?: PairingProfile) {
    const selectedProfile = profile ?? this.state.pairingProfile
    if (profile) this.emit({pairingProfile: profile})
    this.emit({pairing: {step: "searching"}})
    this.later(1600, () => {
      const outcome = this.nextSearch
      if (outcome === "not-found") return this.emit({pairing: {step: "not-found"}})
      const candidate: Candidate = selectedProfile === "aios.device.rayneo-x3-pro"
        ? {id: "x3-demo", name: "RayNeo X3 Pro", profile: selectedProfile}
        : outcome === "third-party"
          ? {id: "lumen", name: "Lumen Air", maker: "Lumen Labs", battery: 64}
          : {id: "g1", name: "AIOS Glass G1", battery: outcome === "low-battery" ? 4 : 76}
      this.emit({pairing: outcome === "low-battery" ? {step: "low-battery", candidate} : {step: "found", candidate}})
    })
  }
  connect(candidate: Candidate) {
    this.emit({pairing: {step: "connecting", candidate, progress: 0.1}})
    ;[0.35, 0.6, 0.85, 1].forEach((progress, i) =>
      this.later(700 * (i + 1), () => {
        if (this.state.pairing.step !== "connecting") return
        this.emit({pairing: {step: "connecting", candidate, progress}})
      }),
    )
    this.later(700 * 4 + 300, () => {
      if (this.state.pairing.step !== "connecting") return
      const device: Glasses = candidate.profile === "aios.device.rayneo-x3-pro"
        ? {id: candidate.id, name: candidate.name, profile: candidate.profile, phase: "connected", capabilities: [], firmwareUpdate: "companion"}
        : candidate.id === "lumen"
          ? {id: "lumen", name: "Lumen Air", maker: "Lumen Labs", phase: "connected", battery: 64, remainingMinutes: 540, inCase: true, capabilities: ["microphone", "speaker", "display"], firmwareUpdate: "companion", firmware: "1.4.2"}
          : {id: "g1", name: "AIOS Glass G1", phase: "connected", battery: candidate.battery, remainingMinutes: 300, capabilities: g1Capabilities, firmware: "1.4.2", storageLeftGb: 12.4, unimported: 24}
      const devices = [...this.state.devices.filter((d) => d.id !== device.id), device]
      this.emit({devices, activeId: this.state.activeId ?? device.id, pairing: {step: "idle"}})
    })
  }
  cancelPairing() {
    this.timers.forEach(clearTimeout)
    this.emit({pairing: {step: "idle"}})
  }
  /** Tries three times, as the design assumes; the fake fails when failNextReconnect is set. */
  reconnect(id?: string) {
    this.patchDevice(id, {phase: "reconnecting"})
    this.later(2400, () => {
      if (this.state.failNextReconnect) {
        this.patchDevice(id, {phase: "failed"})
        this.emit({failNextReconnect: false})
      } else this.patchDevice(id, {phase: "connected", battery: 81, remainingMinutes: 295})
    })
  }
  disconnect(id?: string) {
    this.patchDevice(id, {phase: "away", lastSeen: this.now()})
  }
  forget(id?: string) {
    const target = id ?? this.state.activeId
    const devices = this.state.devices.filter((d) => d.id !== target)
    this.emit({devices, activeId: devices[0]?.id})
  }
  select(id: string) {
    this.emit({activeId: id})
  }
  /** Simulates the glasses dropping (for the walkthrough). */
  drop(phase: "nearby" | "away" | "battery" | "in-case" = "nearby") {
    this.patchDevice(undefined, {phase, lastSeen: this.now()})
  }
  setFailNextReconnect(value: boolean) {
    this.emit({failNextReconnect: value})
  }
}

/** Wraps the Host's GlassHostController: search, pair, reconnect, disconnect, forget, select. */
type ControllerDevice = {id: string; name: string; profile: string}
type ControllerKnown = ControllerDevice & {available: boolean; battery: number | null; charging: boolean | null}
type ControllerLike = {
  getSnapshot(): {
    phase: string
    device: ControllerDevice | null
    connection: {state: string}
    linkReason?: "meta-authorization" | "meta-unavailable" | "firmware-incompatible"
    candidates: ControllerDevice[]
    searched: boolean
    errorCode?: string
    /** Every pair connected through AIOS, with its live link (PlatformSnapshot.known). */
    known?: ControllerKnown[]
    /** Adapter capability declarations (PlatformSnapshot.capabilities). */
    capabilities?: {id: string; declaration: string}[]
  }
  subscribe(fn: () => void): () => void
  start(): Promise<void>
  stop(): void
  /** Must interrupt in-flight discovery/connection, not wait behind the controller's busy phase. */
  cancelPairing?(): Promise<unknown>
  refreshConnection(): Promise<void>
  search(profile: "aios.device.simulator" | "aios.device.camera-audio-reference" | PairingProfile | "aios.device.unknown"): Promise<unknown>
  pair(device: {id: string; name: string; profile: string}): Promise<unknown>
  reconnect(): Promise<unknown>
  disconnect(): Promise<unknown>
  forget(): Promise<unknown>
}
const capabilitiesFor = (profile: string, declarations?: {id: string; declaration: string}[]): Capability[] => {
  if (profile === "aios.device.rayneo-x3-pro") {
    const supported = new Set(declarations?.filter(c => c.declaration === "supported").map(c => c.id))
    return ([['aios.photo', 'camera'], ['aios.microphone', 'microphone'], ['aios.speaker', 'speaker'],
      ['aios.display', 'display'], ['aios.imu', 'imu']] as const).flatMap(([id, capability]) => supported.has(id) ? [capability] : [])
  }
  return profile === "aios.device.meta-rayban" ? ["camera", "microphone", "speaker"] : g1Capabilities
}
export class ControllerDeviceGateway implements DeviceGateway {
  private cached?: DeviceSnapshot
  private pairing: Pairing = {step: "idle"}
  private listeners = new Set<() => void>()
  private searchGeneration = 0
  private searchTimers: ReturnType<typeof setTimeout>[] = []
  private connectTimer?: ReturnType<typeof setTimeout>
  private cancelling: Promise<unknown> = Promise.resolve()
  private reconnecting = false
  private reconnectFailed = false
  /** Pairs seen in this session; used until the controller forwards the adapter's known list. */
  private remembered = new Map<string, ControllerDevice>()
  /** Last observed controller link state, to notice a drop. */
  private linked = false
  /** Last charge reading while the link was up; the drop reason is read from it. */
  private reading: {battery: number | null; charging: boolean | null} = {battery: null, charging: null}
  private dropReason?: "battery" | "in-case"
  private lastSeen?: number
  /** The user (or a switch) asked for the disconnect; the drop is not a case or battery event. */
  private userDisconnect = false
  /** Id of the pair being switched to. */
  private switching?: string
  constructor(
    private controller: ControllerLike,
    private profile: Parameters<ControllerLike["search"]>[0] = "aios.device.camera-audio-reference",
    private battery: () => number | null = () => null,
    private requestAccess: () => Promise<boolean> = async () => false,
    private candidateBattery: (id: string) => Promise<{battery?: number | null; charging?: boolean | null}> = async () => ({}),
    private charging: () => boolean | null = () => null,
    private now: () => number = () => Date.now(),
  ) {
    this.linked = controller.getSnapshot().connection.state === "connected"
    controller.subscribe(() => {
      const s = controller.getSnapshot()
      const connected = s.connection.state === "connected"
      if (connected) {
        this.reconnectFailed = false
        this.dropReason = undefined
        this.userDisconnect = false
        this.observeReading()
      } else if (this.linked) this.dropped()
      this.linked = connected
      if (s.device) this.remembered.set(s.device.id, s.device)
      if (this.pairing.step === "connecting" && connected && s.device?.id === this.pairing.candidate.id) {
        if (this.connectTimer) clearTimeout(this.connectTimer)
        this.set({step: "idle"})
      }
      this.cached = undefined
      this.listeners.forEach((l) => l())
    })
  }
  private notify() {
    this.cached = undefined
    this.listeners.forEach((listener) => listener())
  }
  batteryChanged() {
    if (this.linked) this.observeReading()
    this.notify()
  }
  /** Only real readings are kept; a null after the link drops must not erase the last one. */
  private observeReading() {
    if (this.controller.getSnapshot().device?.profile === "aios.device.rayneo-x3-pro") {
      this.reading = {battery: null, charging: null}
      return
    }
    const battery = batteryLevel(this.battery())
    const charging = this.charging()
    if (battery !== null) this.reading.battery = battery
    if (typeof charging === "boolean") this.reading.charging = charging
  }
  /**
   * Why the link went away, from the last reading while it was up. The glasses
   * report no case or power-off event, so the rule is:
   * - charging at the drop → 「盒子里」: Ray-Ban Meta only charges in its case, and
   *   closing the lid ends the link;
   * - ≤ EMPTY_BATTERY_PERCENT at the drop → 「没电」: the glasses shut down;
   * - otherwise an ordinary disconnect (away).
   * A disconnect the user asked for is never read as a case or battery event.
   */
  private dropped() {
    this.lastSeen = this.now()
    this.dropReason = this.userDisconnect ? undefined : this.reading.charging === true ? "in-case" : batteryEmpty(this.reading.battery) ? "battery" : undefined
    this.userDisconnect = false
    this.reading = {battery: null, charging: null}
  }
  /** The adapter's known list when the controller forwards it; otherwise the pairs seen this session. */
  private knownList(s: ReturnType<ControllerLike["getSnapshot"]>): ControllerKnown[] {
    const list: ControllerKnown[] = s.known ? [...s.known] : [...this.remembered.values()].map((d) => ({...d, available: false, battery: null, charging: null}))
    if (s.device && !list.some((k) => k.id === s.device!.id)) list.unshift({...s.device, available: true, battery: null, charging: null})
    return list
  }
  snapshot = () => {
    if (this.cached) return this.cached
    const s = this.controller.getSnapshot()
    const connected = s.connection.state === "connected"
    const phase: GlassesPhase =
      connected ? "connected"
      : this.reconnecting || this.switching || s.phase === "connecting" || s.connection.state === "connecting" ? "reconnecting"
      : this.reconnectFailed || s.linkReason === "firmware-incompatible" ? "failed"
      : this.dropReason ?? "away"
    const active = s.device
    // X3 v1 has no battery reporting. A stale Meta reading must not become an X3 reading.
    const battery = active?.profile === "aios.device.rayneo-x3-pro" ? null : batteryLevel(this.battery())
    const charging = active?.profile === "aios.device.rayneo-x3-pro" ? null : this.charging()
    const devices: Glasses[] = this.knownList(s).map((k) => {
      if (active && k.id === active.id)
        return {
          id: active.id,
          name: active.name,
          profile: active.profile,
          phase,
          linkReason: s.linkReason,
          ...(battery !== null ? {battery} : {}),
          ...(typeof charging === "boolean" ? {charging} : {}),
          // Ray-Ban Meta only charges in its case: charging while linked means it is there (lid open).
          ...(connected && charging === true && active.profile === "aios.device.meta-rayban" ? {inCase: true} : {}),
          ...(!connected && this.lastSeen !== undefined ? {lastSeen: this.lastSeen} : {}),
          ...(this.switching === active.id ? {switching: true} : {}),
          capabilities: capabilitiesFor(active.profile, s.capabilities),
          firmwareUpdate: firmwareUpdateOwner(s.capabilities, active.profile),
        }
      const switching = this.switching === k.id
      return {
        id: k.id,
        name: k.name,
        profile: k.profile,
        phase: switching ? "reconnecting" : "away",
        standby: true,
        ...(switching ? {switching: true} : {}),
        ...(k.battery !== null ? {battery: k.battery} : {}),
        ...(typeof k.charging === "boolean" ? {charging: k.charging} : {}),
        capabilities: capabilitiesFor(k.profile),
        firmwareUpdate: firmwareUpdateOwner(s.capabilities, k.profile),
      }
    })
    this.cached = {devices, activeId: active?.id, pairing: this.pairing, pairingProfile: this.profile}
    return this.cached
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private set(pairing: Pairing) {
    if (pairing.step !== "searching" && pairing.step !== "searching-long") {
      this.searchTimers.forEach(clearTimeout)
      this.searchTimers = []
    }
    this.pairing = pairing
    this.cached = undefined
    this.listeners.forEach((l) => l())
  }
  private waitUntilIdle(): Promise<boolean> {
    if (this.controller.getSnapshot().phase === "idle") return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      let unsubscribe = () => {}
      const finish = (ready: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        unsubscribe()
        resolve(ready)
      }
      const timeout = setTimeout(() => finish(false), 8000)
      unsubscribe = this.controller.subscribe(() => {
        if (this.controller.getSnapshot().phase === "idle") finish(true)
      })
      if (this.controller.getSnapshot().phase === "idle") finish(true)
    })
  }
  search(profile?: PairingProfile) {
    if (["searching", "searching-long", "connecting"].includes(this.pairing.step)) this.cancelPairing()
    if (profile) this.profile = profile
    const requestedProfile = this.profile
    const generation = ++this.searchGeneration
    const startedAt = Date.now()
    this.searchTimers.forEach(clearTimeout)
    this.searchTimers = []
    this.set({step: "searching"})
    this.searchTimers.push(setTimeout(() => {
      if (generation === this.searchGeneration && this.pairing.step === "searching") this.set({step: "searching-long"})
    }, 8000))
    this.searchTimers.push(setTimeout(() => {
      if (generation === this.searchGeneration && (this.pairing.step === "searching" || this.pairing.step === "searching-long")) {
        this.searchGeneration++
        this.cancelNativePairing()
        this.set({step: "not-found", reason: "scan"})
      }
    }, 20_000))
    void (async () => {
      try {
        await this.cancelling
        if (generation !== this.searchGeneration) return
        // The old Host asks for Nearby Devices before scanning. The Hub must
        // use the same consent path; refresh() alone never requests a grant.
        if (!await this.requestAccess()) {
          if (generation === this.searchGeneration) this.set({step: "not-found", reason: "permission"})
          return
        }
        if (generation !== this.searchGeneration) return
        await this.controller.start()
        if (!await this.waitUntilIdle()) throw new Error("controller not ready")
        if (generation !== this.searchGeneration) return
        const searched = await this.controller.search(requestedProfile)
        if (generation !== this.searchGeneration) return
        if (!searched) {
          this.set({step: "not-found", reason: this.controller.getSnapshot().errorCode === "aios.error.not_ready" ? "authorization" : "scan"})
          return
        }
        // A cached Meta device may arrive before the sheet finishes opening.
        // Keep the real searching state visible long enough for its feedback to read.
        const remaining = MIN_SEARCH_VISIBLE_MS - (Date.now() - startedAt)
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
        if (generation !== this.searchGeneration) return
        // 连一副新的: offer a pair the Hub has not connected before, ahead of ones it knows.
        const s = this.controller.getSnapshot()
        const known = new Set(this.knownList(s).map((k) => k.id))
        const candidates = s.candidates.filter(c => c.profile === requestedProfile)
        const candidate = candidates.find((c) => !known.has(c.id)) ?? candidates[0]
        if (!candidate) return this.set({step: "not-found"})
        const found: Candidate = {id: candidate.id, name: candidate.name, profile: candidate.profile}
        if (found.profile === "aios.device.meta-rayban") {
          const reading: {battery?: number | null; charging?: boolean | null} = await this.candidateBattery(found.id).catch(() => ({}))
          if (generation !== this.searchGeneration) return
          const level = batteryLevel(reading.battery)
          if (level !== null) found.battery = level
          if (typeof reading.charging === "boolean") found.charging = reading.charging
        }
        this.set(batterySeverity(found.battery, found.charging) === "critical"
          ? {step: "low-battery", candidate: found}
          : {step: "found", candidate: found})
      } catch {
        if (generation === this.searchGeneration) this.set({step: "not-found", reason: "scan"})
      }
    })()
  }
  connect(candidate: Candidate) {
    const device = this.controller.getSnapshot().candidates.find((d) => d.id === candidate.id && d.profile === this.profile)
    if (!device) return
    const generation = this.searchGeneration
    this.set({step: "connecting", candidate, progress: 0.3})
    void this.controller.pair(device).then((paired) => {
      if (generation !== this.searchGeneration || this.pairing.step !== "connecting" || this.pairing.candidate.id !== candidate.id) return
      if (!paired) return this.set({step: "not-found", reason: "connect"})
      if (this.controller.getSnapshot().connection.state === "connected" && this.controller.getSnapshot().device?.id === candidate.id) return this.set({step: "idle"})
      this.set({step: "connecting", candidate, progress: 0.7})
      this.connectTimer = setTimeout(() => {
        if (generation === this.searchGeneration && this.pairing.step === "connecting") {
          this.searchGeneration++
          this.cancelNativePairing()
          this.set({step: "not-found", reason: "connect"})
        }
      }, 10_000)
    }).catch(() => {if (generation === this.searchGeneration && this.pairing.step === "connecting") this.set({step: "not-found", reason: "connect"})})
  }
  private cancelNativePairing() {
    // stop() closes the existing GlassPlatform when a controller lacks a narrower interrupt.
    try {this.cancelling = Promise.resolve(this.controller.cancelPairing ? this.controller.cancelPairing() : this.controller.stop())}
    catch (error) {this.cancelling = Promise.reject(error)}
    void this.cancelling.catch(() => {})
  }
  cancelPairing() {
    const pending = this.pairing.step !== "idle"
    this.searchGeneration++
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.set({step: "idle"})
    if (pending) this.cancelNativePairing()
  }
  async resumeAfterAuthorization() {
    // X3's confirmation is tied to the selected GATT connection, not app foregrounding.
    if (this.profile === "aios.device.rayneo-x3-pro") return
    if (this.pairing.step !== "not-found" || this.pairing.reason !== "authorization") return
    try {
      await this.controller.refreshConnection()
      if (this.pairing.step === "not-found" && this.pairing.reason === "authorization" &&
          this.controller.getSnapshot().linkReason !== "meta-authorization") this.search()
    } catch {
      // Keep the authorization card visible until Meta AI is ready.
    }
  }
  reconnect(id?: string) {
    const active = this.controller.getSnapshot().device?.id
    if (id !== undefined && id !== active) return this.select(id)
    if (this.reconnecting) return
    this.reconnecting = true
    this.reconnectFailed = false
    this.notify()
    const reconnect = async () => {
      if (this.controller.getSnapshot().device?.profile === "aios.device.rayneo-x3-pro") {
        this.userDisconnect = false
        // Explicit X3 reconnect must restore Host consent after global revoke.
        // Wait only for the existing permission request, before any BLE setup.
        if (!await this.requestAccess()) return false
        if (this.userDisconnect || this.controller.getSnapshot().device?.id !== active) return false
      }
      return this.controller.reconnect()
    }
    void reconnect().then((started) => {
      this.reconnectFailed = !started || this.controller.getSnapshot().connection.state !== "connected"
    }).catch(() => {
      this.reconnectFailed = true
    }).finally(() => {
      this.reconnecting = false
      this.notify()
    })
  }
  disconnect() {
    this.userDisconnect = true
    void this.controller.disconnect()
  }
  /** Releases the current pair, then pairs the target through the same commands. */
  private async switchTo(target: ControllerDevice): Promise<boolean> {
    const s = this.controller.getSnapshot()
    if (s.device && s.device.id !== target.id) {
      this.userDisconnect = true
      await this.controller.disconnect()
      if (!await this.waitUntilIdle()) return false
    }
    const paired = await this.controller.pair({id: target.id, name: target.name, profile: target.profile})
    return !!paired && await this.waitUntilIdle()
  }
  forget(id?: string) {
    const s = this.controller.getSnapshot()
    const active = s.device
    if (id === undefined || active?.id === id) {
      if (active) this.remembered.delete(active.id)
      void this.controller.forget()
      return
    }
    const target = this.knownList(s).find((k) => k.id === id)
    if (!target || this.switching) return
    this.remembered.delete(id)
    this.switching = id
    this.notify()
    // The contract forgets the selected pair only: select the other pair, forget it,
    // then return to the one that was in use.
    void (async () => {
      try {
        if (await this.switchTo(target)) {
          await this.controller.forget()
          if (active) {
            await this.waitUntilIdle()
            await this.controller.pair(active)
          }
        }
      } catch {
        // The controller reports its own error; the list re-renders from its state.
      } finally {
        this.switching = undefined
        this.userDisconnect = false
        this.notify()
      }
    })()
  }
  /** Switch the pair in use: disconnect the current one and connect the selected one. */
  select(id: string) {
    const s = this.controller.getSnapshot()
    if (s.device?.id === id || this.switching) return
    const target = this.knownList(s).find((k) => k.id === id)
    if (!target) return
    this.switching = id
    this.reconnectFailed = false
    this.notify()
    void (async () => {
      try {
        const connected = await this.switchTo(target)
        this.reconnectFailed = !connected || this.controller.getSnapshot().connection.state !== "connected"
      } catch {
        this.reconnectFailed = true
      } finally {
        this.switching = undefined
        this.userDisconnect = false
        this.notify()
      }
    })()
  }
}

let gateway: DeviceGateway = new FakeDeviceGateway()
const gatewayListeners = new Set<() => void>()
let gatewayUnsubscribe = gateway.subscribe(() => gatewayListeners.forEach((l) => l()))
export const deviceGateway = () => gateway
export function setDeviceGateway(next: DeviceGateway) {
  gatewayUnsubscribe()
  gateway = next
  gatewayUnsubscribe = gateway.subscribe(() => gatewayListeners.forEach((l) => l()))
  gatewayListeners.forEach((l) => l())
}
export const subscribeGateway = (listener: () => void) => {
  gatewayListeners.add(listener)
  return () => {
    gatewayListeners.delete(listener)
  }
}
export function useDevices(): DeviceSnapshot & {active?: Glasses; gateway: DeviceGateway} {
  const snap = useSyncExternalStore(subscribeGateway, () => gateway.snapshot())
  return {...snap, active: snap.devices.find((d) => d.id === snap.activeId), gateway}
}
