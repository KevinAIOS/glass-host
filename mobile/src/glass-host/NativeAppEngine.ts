import {nativeLocalRequests} from "./NativeLocalServices"
import {MiniappRequestType as Request, MiniappResponseType as Response} from "../../modules/miniapp/src/protocol"
import type {InstalledMiniappManifest} from "../../modules/engine/src/services/LocalMiniappRuntime"

export interface NativeLifecycle {
  kind: string
  packageName: string
  sessionId: string
  payload: string
}
export interface NativeAppBinding {
  nativeAppPermissions(name: string): string[]
  nativeAppAuthorize(id: string, operation: string, payload: string): boolean
  nativeAppReady(id: string, state: string): Promise<void>
  nativeAppDeliver(id: string, event: string): Promise<void>
  nativeAppFailed(id: string, reason: string): Promise<void>
  nativeAppCleaned(id: string, success: boolean): Promise<void>
}
interface Runtime {
  registerApp(name: string, send: (raw: string) => void, manifest?: InstalledMiniappManifest): void
  unregisterApp(name: string): void
  drainTeardowns(name: string): Promise<void>
  handleRawMessage(name: string, raw: string): void
  waitForConnect(name: string, timeout: number): Promise<void>
  getDiagnosticSnapshot(): {connectedApps: Array<string | {packageName: string}>}
}
interface Entry {
  id: string
  manifest: InstalledMiniappManifest
  generation: number
  announced: boolean
}
const streams: Record<string, string> = {
  "device.battery": "phone_battery",
  "device.connection": "glasses_connection_state",
  "input.button": "button_press",
  "input.touch": "touch_event",
  "input.head": "head_position",
  "input.imu": "accel_event",
  "input.action": "aios_semantic_action",
  "input.focus": "aios_input_focus",
  "microphone.audio": "audio_chunk",
  "microphone.lc3": "audio_chunk:lc3",
  "microphone.health": "mic_health",
  "microphone.vad": "vad",
  "transcription": "transcription:auto",
  "location": "location_update",
  "notification.posted": "phone_notification",
  "notification.dismissed": "phone_notification_dismissed",
}
const publicStreams = Object.fromEntries(Object.entries(streams).map(([key, value]) => [value, key]))

/** The sole translation boundary; public Native SDK never imports upstream protocol types. */
export class NativeAppEngine {
  private entries = new Map<string, Entry>()
  private queues = new Map<string, Promise<void>>()
  constructor(
    private runtime: Runtime,
    private binding: NativeAppBinding,
    private display: {
      present(name: string, text: string): Promise<unknown>
      clear(name: string): void
      release(name: string): Promise<void>
    },
    private changed: () => void = () => {},
  ) {}
  owns(name: string) {
    return this.entries.has(name)
  }
  accept(event: NativeLifecycle): Promise<void> {
    if (!event.packageName) return Promise.resolve()
    const name = event.packageName
    const next = (this.queues.get(name) ?? Promise.resolve()).catch(() => {}).then(() => this.process(event))
    this.queues.set(name, next)
    void next
      .finally(() => {
        if (this.queues.get(name) === next) this.queues.delete(name)
      })
      .catch(() => {})
    return next
  }
  private inbound(name: string, payload: Record<string, unknown>, requestId?: string) {
    this.runtime.handleRawMessage(name, JSON.stringify({payload, requestId}))
  }
  private async install(name: string, entry: Entry) {
    const generation = ++entry.generation
    this.runtime.registerApp(
      name,
      (raw) => {
        if (this.entries.get(name) !== entry || entry.generation !== generation) return
        const envelope = JSON.parse(raw),
          payload = envelope.payload
        if (payload.type === Response.CONNECT_ACK) {
          const state = {
            type: entry.announced ? "capabilities_changed" : "ready",
            protocol: 1,
            capabilities: payload.capabilities,
            permissions: Object.fromEntries(
              (entry.manifest.permissions ?? []).map((p) => [
                p.type,
                this.binding.nativeAppPermissions(name).includes(p.type),
              ]),
            ),
            operations: [
              ...Object.keys(nativeLocalRequests),
              "subscribe",
              "presentation.text",
              "presentation.render",
              "presentation.submit",
              "presentation.clear",
              "camera.photo",
              "media.record",
              "media.stop",
            ],
          }
          if (!entry.announced) {
            entry.announced = true
            void this.binding.nativeAppReady(entry.id, JSON.stringify(state))
          } else void this.binding.nativeAppDeliver(entry.id, JSON.stringify(state))
        } else if (payload.type === Response.SPEAKER_STATE) {
          void this.binding.nativeAppDeliver(
            entry.id,
            JSON.stringify({type: "event", event: "speaker.state", data: payload}),
          )
        } else if (payload.type === Request.PING) {
          void this.binding.nativeAppDeliver(entry.id, JSON.stringify({type: "ping"}))
        } else if (
          payload.type === Response.EVENT &&
          (publicStreams[payload.streamType] || payload.streamType?.startsWith("transcription:"))
        ) {
          const eventName =
            publicStreams[payload.streamType] ??
            (payload.streamType?.startsWith("transcription:") ? "transcription" : undefined)
          // Re-check current native consent at delivery; queued sensor events cannot outlive revocation.
          if (this.binding.nativeAppAuthorize(entry.id, "subscribe", JSON.stringify({events: [eventName]})))
            void this.binding.nativeAppDeliver(
              entry.id,
              JSON.stringify({type: "event", event: eventName, data: payload.data}),
            )
        } else if (payload.type === Response.REQUEST_RESULT || payload.type === Response.ERROR) {
          void this.binding.nativeAppDeliver(
            entry.id,
            JSON.stringify({
              type: "result",
              requestId: envelope.requestId,
              success: payload.type === Response.REQUEST_RESULT && payload.ok === true,
              data: payload.data,
              error: payload.error ?? payload.code,
            }),
          )
        }
        this.changed()
      },
      entry.manifest,
    )
    this.inbound(name, {type: Request.CONNECT})
    await this.runtime.waitForConnect(name, 8000)
  }
  private async process(event: NativeLifecycle) {
    const {packageName: name, sessionId: id, kind} = event
    const payload = JSON.parse(event.payload || "{}")
    let entry = this.entries.get(name)
    if (kind === "attach") {
      try {
        if (
          entry ||
          this.runtime
            .getDiagnosticSnapshot()
            .connectedApps.some((a) => (typeof a === "string" ? a : a.packageName) === name)
        )
          throw new Error("PACKAGE_ID_IN_USE")
        entry = {
          id,
          manifest: {version: payload.version, permissions: payload.permissions.map((type: string) => ({type}))},
          generation: 0,
          announced: false,
        }
        this.entries.set(name, entry)
        await this.install(name, entry)
      } catch (error) {
        await this.binding.nativeAppFailed(id, String(error))
        throw error
      }
    } else if (kind === "detach") {
      try {
        if (
          entry?.id === id ||
          (!entry &&
            !this.runtime
              .getDiagnosticSnapshot()
              .connectedApps.some((a) => (typeof a === "string" ? a : a.packageName) === name))
        ) {
          if (entry) entry.generation++
          this.runtime.unregisterApp(name)
          await this.runtime.drainTeardowns(name)
          await this.display.release(name)
          this.entries.delete(name)
        }
        await this.binding.nativeAppCleaned(id, true)
      } catch (error) {
        await this.binding.nativeAppCleaned(id, false)
        throw error
      }
    } else if (entry?.id === id && kind === "permission") {
      // Shared Engine cleanup releases only this owner's subscriptions, display and media.
      try {
        entry.generation++
        this.runtime.unregisterApp(name)
        await this.runtime.drainTeardowns(name)
        await this.display.release(name)
        await this.install(name, entry)
      } catch (error) {
        await this.binding.nativeAppFailed(id, "PERMISSION_CLEANUP_FAILED")
        throw error
      }
    } else if (entry?.id === id && kind === "request") {
      const {operation, requestId, payload: body} = payload
      const reply = (success: boolean, data?: unknown, error?: string) =>
        this.binding.nativeAppDeliver(id, JSON.stringify({type: "result", requestId, success, data, error}))
      if (!this.binding.nativeAppAuthorize(id, operation, JSON.stringify(body))) {
        await reply(false, undefined, "PERMISSION_REVOKED")
        return
      }
      try {
        if (Object.prototype.hasOwnProperty.call(nativeLocalRequests, operation)) {
          this.inbound(
            name,
            {
              ...body,
              ...(operation === "blob.read"
                ? {maxBytes: Math.min(8192, Math.max(1, Number(body.maxBytes) || 8192))}
                : {}),
              type: nativeLocalRequests[operation],
            },
            requestId,
          )
          return
        }
        switch (operation) {
          case "pong":
            this.inbound(name, {type: Response.PONG})
            await reply(true)
            break
          case "subscribe":
            this.inbound(
              name,
              {type: Request.SUBSCRIBE, subscriptions: body.events.map((key: string) => streams[key])},
              requestId,
            )
            break
          case "presentation.render":
            this.inbound(
              name,
              {type: Request.RENDER, elements: body.elements, view: body.view, durationMs: body.durationMs},
              requestId,
            )
            break
          case "presentation.submit":
            this.inbound(name, {type: Request.PRESENTATION, presentation: body}, requestId)
            break
          case "presentation.text":
            await reply(true, await this.display.present(name, body.text))
            break
          case "presentation.clear":
            this.display.clear(name)
            await reply(true)
            break
          case "camera.photo":
            this.inbound(name, {...body, type: Request.PHOTO}, requestId)
            break
          case "media.record":
            this.inbound(name, {type: Request.VIDEO_RECORDING_START, recordingId: body.recordingId}, requestId)
            break
          case "media.stop":
            this.inbound(name, {type: Request.VIDEO_RECORDING_STOP, recordingId: body.recordingId}, requestId)
            break
          default:
            await reply(false, undefined, "UNKNOWN_OPERATION")
        }
      } catch (error) {
        await reply(false, undefined, String(error))
      }
    }
    this.changed()
  }
  async shutdown() {
    await Promise.allSettled([...this.queues.values()])
    for (const [name, entry] of this.entries) {
      entry.generation++
      this.runtime.unregisterApp(name)
      await this.runtime.drainTeardowns(name)
      await this.display.release(name)
      this.entries.delete(name)
    }
  }
}
