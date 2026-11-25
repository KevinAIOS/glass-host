import {encodeMessage, MAX_REQUEST_BYTES, X3Error, X3FrameDecoder, type Json, type JsonObject, type X3Event, type X3Message} from "./wire"

/** An already selected/bonded connection. It must serialize ATT writes and disconnect its native queue. */
export interface X3Link {
  write(data: Uint8Array): Promise<void>
  disconnect(): Promise<void>
  listen(data: (chunk: Uint8Array) => void, lost: () => void): () => void
}
export interface X3Timers {
  setTimeout(callback: () => void, milliseconds: number): unknown
  clearTimeout(handle: unknown): void
}
const timers: X3Timers = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
type Pending = {resolve(value: Json): void; reject(error: X3Error): void; timer: unknown; detach(): void}
type Outgoing = {data: Uint8Array; id: string; cancel: boolean}

/** No device operations before hello succeeds; deadlines include time in the bounded write queue. */
export class X3Session {
  private decoder = new X3FrameDecoder()
  private pending = new Map<string, Pending>()
  private queue: Outgoing[] = []
  private writing = false
  private sequence = 0
  private nextId = 0
  private closed = false
  private ready = false
  private opening?: Promise<Json>
  private closeTask?: Promise<void>
  private detach: () => void = () => {}
  cleanupError: unknown = null
  private listeners = new Set<(event: X3Event) => void>()
  private closeListeners = new Set<(code: string) => void>()
  private closeCode?: string
  constructor(private link: X3Link, readonly session: string, private timeoutMs = 10000, private clock: X3Timers = timers) {
    if (!/^[a-zA-Z0-9_-]{16,128}$/.test(session) || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new X3Error("invalid_session_options")
    this.detach = link.listen(chunk => this.receive(chunk), () => {this.terminate("disconnected")})
  }
  open(): Promise<Json> {
    if (this.closed) return Promise.reject(new X3Error("disconnected"))
    return this.opening ??= this.send("hello", {protocol: 1}).then(value => {
      if (this.closed) throw new X3Error("disconnected")
      if (!value || typeof value !== "object" || Array.isArray(value) || value.protocol !== 1) {
        this.terminate("unsupported_protocol"); throw new X3Error("unsupported_protocol")
      }
      this.ready = true
      return value
    }, error => {this.terminate("handshake_failed"); throw error})
  }
  request(op: string, payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    if (!this.ready || op === "hello") return Promise.reject(new X3Error("not_ready"))
    return this.send(op, payload, signal)
  }
  onEvent(listener: (event: X3Event) => void) {this.listeners.add(listener); return () => {this.listeners.delete(listener)}}
  onClose(listener: (code: string) => void) {
    if (this.closed) listener(this.closeCode ?? "disconnected")
    else this.closeListeners.add(listener)
    return () => {this.closeListeners.delete(listener)}
  }
  private send(op: string, payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    if (this.closed) return Promise.reject(new X3Error("disconnected"))
    if (signal?.aborted) return Promise.reject(new X3Error("cancelled"))
    if (this.pending.size >= 8 || this.queue.length >= 8) return Promise.reject(new X3Error("busy"))
    const id = String(++this.nextId)
    let data: Uint8Array
    try {data = encodeMessage({v: 1, session: this.session, kind: "request", id, op, payload}, MAX_REQUEST_BYTES)}
    catch (error) {return Promise.reject(error)}
    return new Promise((resolve, reject) => {
      const cancel = (code: "cancelled" | "timeout") => {
        if (!this.pending.has(id)) return
        const unsent = this.queue.some(item => item.id === id && !item.cancel)
        this.queue = this.queue.filter(item => item.id !== id)
        this.settle(id, new X3Error(code))
        if (unsent) return
        if (this.queue.length >= 8) return // Cancellation is best effort; the caller is already settled.
        this.queue.unshift({id, cancel: true, data: encodeMessage({v: 1, session: this.session, kind: "cancel", id})})
        void this.pump()
      }
      const abort = () => cancel("cancelled")
      // A slow reply does not mean the native write queue is stuck. Cancel only
      // this request; keep decoding any late frame so subsequent replies stay aligned.
      const timer = this.clock.setTimeout(() => cancel("timeout"), this.timeoutMs)
      this.pending.set(id, {resolve, reject, timer, detach: () => signal?.removeEventListener("abort", abort)})
      signal?.addEventListener("abort", abort, {once: true})
      this.queue.push({id, data, cancel: false})
      void this.pump()
    })
  }
  private async pump() {
    if (this.writing || this.closed) return
    this.writing = true
    try {
      while (this.queue.length && !this.closed) {
        const item = this.queue.shift()!
        if (!item.cancel && !this.pending.has(item.id)) continue
        try {await this.link.write(item.data)} catch (error) {
          if (error instanceof X3Error && error.code === "transport_timeout") {
            if (!item.cancel) this.settle(item.id, error)
            // The link retains native write ownership until its callback arrives.
            // Other requests keep their own deadlines; an old wait cannot close
            // an otherwise working audio/display connection.
            continue
          }
          throw error
        }
      }
    } catch {this.terminate("transport_error")}
    finally {this.writing = false}
  }
  private receive(chunk: Uint8Array) {
    if (this.closed) return
    let messages: X3Message[]
    try {messages = this.decoder.push(chunk)} catch {this.terminate("invalid_frame"); return}
    for (const message of messages) {
      if (this.closed) break
      if (message.session !== this.session) continue
      if (message.kind === "response") {
        if (message.ok) this.settle(message.id, undefined, message.value)
        else this.settle(message.id, new X3Error(message.error.code))
      } else if (message.kind === "event") {
        if (!this.ready || message.sequence <= this.sequence) continue
        this.sequence = message.sequence
        for (const listener of this.listeners) {try {listener(message)} catch { /* Consumer cannot disrupt resource cleanup. */ }}
      } else {this.terminate("unexpected_message")}
    }
  }
  private settle(id: string, error?: X3Error, value: Json = null) {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id); this.clock.clearTimeout(pending.timer); pending.detach()
    if (error) pending.reject(error); else pending.resolve(value)
  }
  private terminate(code: string) {void this.close(code).catch(() => {})}
  close(code = "disconnected"): Promise<void> {
    if (this.closeTask) return this.closeTask
    this.closed = true; this.ready = false
    this.closeCode = code
    // Publish teardown before detaching: some native listeners report loss during removal.
    this.closeTask = Promise.resolve().then(() => this.link.disconnect()).catch(error => {this.cleanupError = error; throw error})
    try {this.detach()} catch (error) {this.cleanupError = error}
    this.decoder.reset(); this.queue = []; this.listeners.clear()
    for (const id of this.pending.keys()) this.settle(id, new X3Error(code))
    for (const listener of this.closeListeners) {try {listener(code)} catch { /* Cleanup must reach every owner. */ }}
    this.closeListeners.clear()
    // Explicit close, native loss or protocol failure owns teardown; a deadline alone does not.
    return this.closeTask
  }
}
