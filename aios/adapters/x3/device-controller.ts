import type {X3Candidate, X3DeviceControl} from "./host-port"
import type {createX3Connection} from "./connection"
import {captureX3Photo, saveX3Photo, type X3PhotoPorts} from "./photo"
import {parseX3Snapshot, type X3Snapshot} from "./snapshot"
import {X3Error, type JsonObject, type X3Event} from "./wire"
import type {MediaStore} from "../../platform/media-store"

type Connection = ReturnType<typeof createX3Connection>
export interface X3ControllerPorts {
  connect(candidate: X3Candidate, signal: AbortSignal): Connection
  discover(signal: AbortSignal): Promise<X3Candidate[]>
  files: X3PhotoPorts["files"]
  store: MediaStore
  now(): number
}

/** Connects the existing PlatformPort and media store to one selected X3 session.
 * Waiting is limited to transport setup, handshake, explicit requests and media persistence.
 * There is no scan/poll/automatic capture during start or snapshot reads.
 */
export class X3DeviceController implements X3DeviceControl {
  private active = false
  private epoch = 0
  private connection?: Connection
  private state?: X3Snapshot
  private listeners = new Set<() => void>()
  private eventListeners = new Set<(event: X3Event) => void>()
  private closing: Promise<void> = Promise.resolve()
  constructor(private ports: X3ControllerPorts) {}
  async start() {const epoch = this.epoch; await this.closing; if (epoch === this.epoch) this.active = true}
  async stop() {this.active = false; await this.disconnect()}
  discover(signal: AbortSignal) {
    if (!this.active || signal.aborted) return Promise.reject(new X3Error("cancelled"))
    return this.ports.discover(signal)
  }
  async connect(candidate: X3Candidate, signal: AbortSignal) {
    const previous = this.disconnect(), epoch = this.epoch
    await previous
    if (!this.active || signal.aborted || epoch !== this.epoch) throw new X3Error("cancelled")
    const connection = this.ports.connect(candidate, signal)
    this.connection = connection
    connection.session.onEvent(event => {
      // The session validates sequence/session; the controller additionally owns selection/lifecycle.
      if (!this.active || !this.state || this.connection !== connection || this.epoch !== epoch) return
      for (const listener of this.eventListeners) {
        if (!this.active || !this.state || this.connection !== connection || this.epoch !== epoch) break
        try {listener(event)} catch { /* One consumer must not block the other owners. */ }
      }
    })
    connection.session.onClose(() => {
      if (this.connection !== connection) return
      this.state = undefined
      for (const listener of this.listeners) {try {listener()} catch { /* Notify other owners. */ }}
    })
    try {
      const state = parseX3Snapshot(await connection.ready)
      if (this.connection !== connection || !this.active || signal.aborted || epoch !== this.epoch)
        throw new X3Error("cancelled")
      this.state = state
      return state
    } catch (error) {
      if (this.connection === connection) {this.connection = undefined; this.state = undefined}
      await connection.close().catch(() => {})
      throw error
    }
  }
  disconnect() {
    ++this.epoch
    const connection = this.connection
    this.connection = undefined; this.state = undefined
    const previous = this.closing
    this.closing = Promise.all([previous, connection?.close()]).then(() => {})
    return this.closing
  }
  async forget(_candidate: X3Candidate) {
    // Host removes its remembered selection. Do not erase a system bond owned by other apps.
    await this.disconnect()
  }
  listenLost(listener: () => void) {this.listeners.add(listener); return () => {this.listeners.delete(listener)}}
  /** Synchronous delivery only; callers must not start unbounded background work here. */
  onEvent(listener: (event: X3Event) => void) {this.eventListeners.add(listener); return () => {this.eventListeners.delete(listener)}}
  /** Opaque token for consumers retaining a temporary frame; reconnect changes it even on the same device. */
  identity(): unknown {return this.active && this.state ? this.connection?.session ?? null : null}
  snapshot(): X3Snapshot | null {
    return this.active && this.state ? {
      protocol: 1, device: {...this.state.device}, capabilities: {...this.state.capabilities},
      ...(this.state.display ? {display: {...this.state.display, fontMetrics: {...this.state.display.fontMetrics,
        glyphWidths: {...this.state.display.fontMetrics.glyphWidths}}}} : {}),
    } : null
  }
  async request(op: "snapshot" | "display.text" | "display.clear" | "display.scene", payload: JsonObject, signal: AbortSignal) {
    const connection = this.connection, state = this.state
    if (!this.active || !connection || !state) throw new X3Error("not_ready")
    if (op === "display.scene" && !state.capabilities.displayScene) throw new X3Error("unsupported_device")
    const value = await connection.session.request(op, payload, signal)
    if (this.connection !== connection || !this.state) throw new X3Error("device_changed")
    if (op === "snapshot") {
      const next = parseX3Snapshot(value)
      if (next.device.id !== state.device.id) {await this.disconnect(); throw new X3Error("device_changed")}
      this.state = next
    }
    return value
  }
  private photoPorts(): X3PhotoPorts {
    const connection = this.connection, state = this.state, epoch = this.epoch
    if (!this.active || !connection || !state) throw new X3Error("not_ready")
    if (!state.capabilities.camera) throw new X3Error("permission_denied")
    return {session: connection.session, deviceId: state.device.id, sdkVersion: "AIOS X3 Bridge v1",
      current: () => this.active && this.epoch === epoch && this.connection === connection &&
        this.state?.device.id === state.device.id && this.state.capabilities.camera,
      now: this.ports.now, files: this.ports.files}
  }
  capture(owner: string, request: string, signal?: AbortSignal) {
    return saveX3Photo(this.photoPorts(), this.ports.store, owner, request, signal)
  }
  look(owner: string, request: string, signal?: AbortSignal) {
    return captureX3Photo(this.photoPorts(), owner, request, signal)
  }
}
