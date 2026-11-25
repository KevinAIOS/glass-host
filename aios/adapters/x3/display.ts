import {X3Error, type JsonObject, type X3Event} from "./wire"

export interface X3DisplayPorts {
  identity(): unknown
  available(): boolean
  request(op: "display.scene" | "display.clear", payload: JsonObject, signal: AbortSignal): Promise<unknown>
}
type Presented = {identity: unknown; appId: string; view: string; epoch: number}

/** Uses the existing session's bounded request queue and deadline. No polling or new queue.
 * The caller waits for the native acknowledgement, not a claim of optical presentation.
 * A monotonic wire epoch survives app-local SceneStore resets within this adapter.
 */
export class X3Display {
  private epoch = 0
  private pending = 0
  private presented?: Presented
  constructor(private ports: X3DisplayPorts) {}

  async output(event: Record<string, unknown>): Promise<void> {
    const raw = event.scene
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new X3Error("unsupported_scene")
    const scene = raw as Record<string, unknown>
    if (event.view !== "main" || scene.view !== "main" || typeof scene.appId !== "string" ||
        !scene.appId || scene.appId.length > 128 || scene.appId.includes("\u0000") || !Number.isSafeInteger(scene.sceneEpoch) ||
        (scene.sceneEpoch as number) < 0 || !Array.isArray(scene.elements) || !Array.isArray(scene.removed))
      throw new X3Error("invalid_scene")
    const identity = this.ports.identity()
    if (!identity || !this.ports.available()) throw new X3Error("not_ready")
    // Copy immediately: caller mutation cannot change queued output or its input ownership.
    const frame = JSON.parse(JSON.stringify(scene)) as JsonObject
    const appId = scene.appId, hasElements = (frame.elements as unknown[]).length > 0
    const epoch = ++this.epoch
    frame.sceneEpoch = epoch
    this.presented = undefined
    this.pending++
    try {
      const receipt = await this.ports.request("display.scene", frame, new AbortController().signal)
      if (!receipt || typeof receipt !== "object" || !("submitted" in receipt) || receipt.submitted !== true ||
          !("sceneEpoch" in receipt) || receipt.sceneEpoch !== epoch) throw new X3Error("invalid_display_receipt")
      if (identity !== this.ports.identity() || !this.ports.available()) throw new X3Error("device_changed")
      if (epoch === this.epoch && hasElements)
        this.presented = {identity, appId, view: "main", epoch}
    } finally {this.pending--}
  }

  async clear(view: string): Promise<void> {
    if (view !== "main") throw new X3Error("unsupported_scene")
    ++this.epoch; this.presented = undefined
    const identity = this.ports.identity()
    if (!identity || !this.ports.available()) throw new X3Error("not_ready")
    this.pending++
    try {
      const receipt = await this.ports.request("display.clear", {}, new AbortController().signal)
      if (!receipt || typeof receipt !== "object" || !("submitted" in receipt) || receipt.submitted !== true)
        throw new X3Error("invalid_display_receipt")
      if (identity !== this.ports.identity()) throw new X3Error("device_changed")
    } finally {this.pending--}
  }

  /** Stale session/scene or a different engine focus never receives this touch. */
  input(event: X3Event, focus: string | null): {kind: string} | null {
    const shown = this.presented, value = event.payload
    if (event.name !== "input" || this.pending || !shown || !this.ports.available() ||
        shown.identity !== this.ports.identity() || focus !== shown.appId ||
        value.appId !== shown.appId || value.view !== shown.view || value.sceneEpoch !== shown.epoch)
      return null
    if (value.type === "tap") return {kind: "single_tap"}
    if (value.type === "swipe" && value.direction === "forward") return {kind: "swipe_forward"}
    if (value.type === "swipe" && value.direction === "backward") return {kind: "swipe_backward"}
    return null
  }
}
