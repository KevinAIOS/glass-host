/**
 * Intent photos (契约 §4.3 camera, fixes P24). One `intent_id` is captured at
 * most once; its result is kept 24 h in MMKV (`aios.code.capture.v1:<slug>`)
 * so status() and a repeated capture() return the same answer after a restart.
 * Only one intent per Experience may be in flight (CAMERA_BUSY otherwise);
 * cancel(intent) aborts exactly that capture.
 */
import {AiosCodeError, type CaptureView} from "../../../modules/miniapp/src/experience"
import type {ApiSlot, CodeCameraPort} from "./code-api"
import type {Kv} from "./types"

export type TakenPhoto = {photo_ref: string; width?: number; height?: number}
export interface CodeCameraDeps {
  kv: Kv
  now(): number
  /** The glasses camera is connected. */
  available(): Promise<boolean>
  /** The existing `sensor-use` decision for this run. */
  permitted(owner: string): Promise<boolean>
  /** Capture one photo; `signal` aborts this capture only. */
  take(owner: string, request: {intent_id: string; max_side?: number; signal: AbortSignal}): Promise<TakenPhoto>
  /** Release the device for this owner after an abort (Meta DAT holds it otherwise). */
  release?(owner: string): Promise<void>
  /** Background-safe timers (BgTimer on the phone). */
  setTimeout?(fn: () => void, ms: number): unknown
  clearTimeout?(id: unknown): void
}
type Stored = CaptureView & {expires_at: number}
const KEY = (slug: string) => `aios.code.capture.v1:${slug}`
const KEEP_MS = 24 * 3600_000
const CAPTURE_TIMEOUT_MS = 20_000
const terminal = (view: CaptureView) => view.state !== "pending"

export class CodeCamera implements CodeCameraPort {
  private inflight = new Map<string, {intent: string; abort: AbortController; promise: Promise<CaptureView>}>()
  constructor(private readonly deps: CodeCameraDeps) {}

  status(slot: ApiSlot, intentId: string): CaptureView | null {
    const view = this.load(slot.slug)[intentId]
    if (!view) return null
    return this.public(view.state === "pending" && this.inflight.get(slot.slug)?.intent !== intentId ? this.interrupted(slot.slug, intentId) : view)
  }

  async capture(slot: ApiSlot, request: {intent_id: string; max_side?: number; reason?: string}): Promise<CaptureView> {
    const intent = request.intent_id
    const running = this.inflight.get(slot.slug)
    if (running?.intent === intent) return running.promise
    const existing = this.load(slot.slug)[intent]
    if (existing) return this.public(terminal(existing) ? existing : this.interrupted(slot.slug, intent))
    if (running) throw new AiosCodeError("CAMERA_BUSY", `intent ${running.intent} is still capturing`)
    // Reserve synchronously so a concurrent call for the same intent shares this capture.
    const abort = new AbortController()
    const promise = (async (): Promise<CaptureView> => {
      if (!(await this.deps.permitted(slot.owner))) throw new AiosCodeError("PERMISSION_DENIED", "Camera use is not allowed right now")
      if (!(await this.deps.available())) throw new AiosCodeError("CAMERA_UNAVAILABLE", "The glasses camera is not connected", true)
      if (abort.signal.aborted) return this.save(slot.slug, {intent_id: intent, state: "cancelled"})
      this.save(slot.slug, {intent_id: intent, state: "pending"})
      let timer: unknown
      const set = this.deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
      const clear = this.deps.clearTimeout ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))
      try {
        const timeout = new Promise<never>((_, reject) => {timer = set(() => {abort.abort(); reject(new AiosCodeError("CAPTURE_TIMEOUT", "no photo within 20 s"))}, CAPTURE_TIMEOUT_MS)})
        const photo = await Promise.race([this.deps.take(slot.owner, {intent_id: intent, ...(request.max_side ? {max_side: request.max_side} : {}), signal: abort.signal}), timeout])
        if (abort.signal.aborted) throw new AiosCodeError("OPERATION_CANCELLED", "cancelled")
        return this.save(slot.slug, {intent_id: intent, state: "captured", photo_ref: photo.photo_ref, captured_at_ms: this.deps.now(),
          ...(photo.width ? {width: photo.width} : {}), ...(photo.height ? {height: photo.height} : {})})
      } catch (error) {
        if (abort.signal.aborted && (error as {code?: string})?.code !== "CAPTURE_TIMEOUT") return this.save(slot.slug, {intent_id: intent, state: "cancelled"})
        const code = String((error as {code?: unknown})?.code ?? (error as Error)?.message ?? "CAPTURE_FAILED").slice(0, 80)
        return this.save(slot.slug, {intent_id: intent, state: "failed", error: code})
      } finally {
        if (timer !== undefined) clear(timer)
      }
    })()
    const settled = () => {if (this.inflight.get(slot.slug)?.abort === abort) this.inflight.delete(slot.slug)}
    promise.then(settled, settled)
    this.inflight.set(slot.slug, {intent, abort, promise})
    return promise
  }

  async cancel(slot: ApiSlot, intentId: string): Promise<CaptureView> {
    const running = this.inflight.get(slot.slug)
    if (running?.intent === intentId) {
      running.abort.abort()
      await this.deps.release?.(slot.owner).catch(() => undefined)
      return running.promise
    }
    const existing = this.load(slot.slug)[intentId]
    if (existing && terminal(existing)) return this.public(existing)
    // Unknown or orphaned: cancelling closes the intent, so it is never captured later.
    return this.save(slot.slug, {intent_id: intentId, state: "cancelled"})
  }

  private interrupted(slug: string, intent: string): CaptureView {
    return this.save(slug, {intent_id: intent, state: "failed", error: "INTERRUPTED"})
  }
  private load(slug: string): Record<string, Stored> {
    const now = this.deps.now()
    const all = this.deps.kv.get<Record<string, Stored>>(KEY(slug)) ?? {}
    return Object.fromEntries(Object.entries(all).filter(([, v]) => v.expires_at > now))
  }
  private save(slug: string, view: CaptureView): CaptureView {
    const all = this.load(slug)
    all[view.intent_id] = {...view, expires_at: this.deps.now() + KEEP_MS}
    this.deps.kv.set(KEY(slug), all)
    return view
  }
  private public(view: CaptureView): CaptureView {
    const {expires_at: _expires, ...rest} = view as Stored
    return rest
  }
}
