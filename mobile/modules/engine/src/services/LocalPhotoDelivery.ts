import type {PhotoDelivery} from "./PhotoDelivery"
export interface LocalPhotoReceiver {
  startPhotoReceiver(): Promise<{uploadUrl: string}>
  stopPhotoReceiver(): Promise<void>
  addListener(
    name: "photoUpload",
    listener: (event: {requestId?: string | null; fileUri: string; byteCount: number}) => void,
  ): {remove(): void}
}
type Ready = {readUrl: string; bytes: number}
type Pending = {promise: Promise<Ready>; resolve: (value: Ready) => void; reject: (error: Error) => void}
/** Reuses the native, phone-owned photo receiver instead of a cloud presign service. */
export class LocalPhotoDelivery implements PhotoDelivery {
  private pending = new Map<string, Pending>()
  private wire = new Map<string, string>()
  private subscription: {remove(): void} | null = null
  private endpoint: Promise<{uploadUrl: string}> | null = null
  private generation = 0
  constructor(private receiver: LocalPhotoReceiver) {}
  async startManagedPhoto(): Promise<{requestId: string; uploadUrl: string; readUrl: string}> {
    const generation = this.generation
    if (!this.subscription)
      this.subscription = this.receiver.addListener("photoUpload", (event) => {
        const id = this.wire.get(event.requestId ?? "")
        const entry = id ? this.pending.get(id) : undefined
        if (!entry) return
        if (!event.fileUri.startsWith("file://") || !Number.isSafeInteger(event.byteCount) || event.byteCount <= 0) {
          entry.reject(new Error("Invalid local photo result"))
          return
        }
        entry.resolve({readUrl: event.fileUri, bytes: event.byteCount})
      })
    const starting = (this.endpoint ??= this.receiver.startPhotoReceiver())
    let endpoint: {uploadUrl: string}
    try {
      endpoint = await starting
    } catch (error) {
      if (this.endpoint === starting) this.endpoint = null
      throw error
    }
    if (generation !== this.generation) throw Object.assign(new Error("Photo receiver stopped"), {code: "cancelled"})
    const requestId = `aios-photo-${Date.now()}-${Math.random().toString(36).slice(2)}`
    let resolve!: Pending["resolve"], reject!: Pending["reject"]
    const promise = new Promise<Ready>((yes, no) => {
      resolve = yes
      reject = no
    })
    void promise.catch(() => {})
    this.pending.set(requestId, {promise, resolve, reject})
    return {requestId, uploadUrl: endpoint.uploadUrl, readUrl: ""}
  }
  linkRequest(wireId: string, requestId: string) {
    this.wire.set(wireId, requestId)
  }
  awaitManagedPhotoReady(requestId: string): Promise<Ready> {
    const entry = this.pending.get(requestId)
    return entry ? entry.promise : Promise.reject(new Error("Unknown photo request"))
  }
  release(requestId: string) {
    this.pending.delete(requestId)
    for (const [wire, id] of this.wire) if (id === requestId) this.wire.delete(wire)
  }
  async stop(): Promise<void> {
    this.generation++
    const starting = this.endpoint
    this.endpoint = null
    this.subscription?.remove()
    this.subscription = null
    for (const entry of this.pending.values())
      entry.reject(Object.assign(new Error("Photo receiver stopped"), {code: "cancelled"}))
    this.pending.clear()
    this.wire.clear()
    if (starting) await starting.catch(() => {})
    await this.receiver.stopPhotoReceiver()
  }
}
