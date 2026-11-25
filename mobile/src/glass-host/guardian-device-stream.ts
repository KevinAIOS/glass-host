import type {RuntimeSocket} from "../../../aios/packages/runtime-client/src/index"

const MAX_STREAMS = 4
const MAX_MESSAGE = 8_000_000
type Trace = (phase: string, sessionId: string, streamId: string) => void
type Channel = {sessionId: string; socket: RuntimeSocket; timer?: unknown; first: boolean}
type Timers = {set(callback: () => void, delay: number): unknown; clear(handle: unknown): void}

/** Only camera-watch guardian sessions opt in. Runtime still owns resume, ordering,
 * output deduplication and playback. No extra output queue or audio path lives here.
 * Waiting callers share the authenticated device socket; bound channels and payloads
 * so a failed guardian cannot grow an unbounded device command queue. */
export class GuardianDeviceStreams {
  private channels = new Map<string, Channel>()
  private sequence = 0
  private closed = false
  constructor(private send: (message: unknown) => void, private trace: Trace = () => {},
    private timers: Timers = {set: (callback, delay) => setTimeout(callback, delay), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)}) {}

  open(sessionId: string): RuntimeSocket {
    if (this.closed || this.channels.size >= MAX_STREAMS || !/^[A-Za-z0-9_.:-]{1,160}$/.test(sessionId))
      throw new Error("GUARDIAN_STREAM_UNAVAILABLE")
    const streamId = `guardian_${++this.sequence}`
    const socket: RuntimeSocket & {readyState: number} = {
      readyState: 0, onopen: null, onmessage: null, onerror: null, onclose: null,
      send: data => {
        if (socket.readyState !== 1 || typeof data !== "string" || data.length > MAX_MESSAGE)
          throw new Error("GUARDIAN_STREAM_NOT_OPEN")
        this.send({type: "guardian_stream", action: "data", streamId, data})
      },
      close: () => this.finish(streamId, 1000, "client_closed", true),
    }
    const channel: Channel = {sessionId, socket, first: true}
    this.channels.set(streamId, channel)
    channel.timer = this.timers.set(() => this.finish(streamId, 4503, "open_timeout", true), 3000)
    this.observe("open_requested", sessionId, streamId)
    try {this.send({type: "guardian_stream", action: "open", streamId, sessionId})}
    catch {this.finish(streamId, 4503, "device_unavailable", false); throw new Error("GUARDIAN_STREAM_UNAVAILABLE")}
    return socket
  }

  receive(message: Record<string, unknown>) {
    if (message.type !== "guardian_stream") return false
    if (this.closed || typeof message.streamId !== "string") return true
    const channel = this.channels.get(message.streamId)
    if (!channel) return true // Late messages after timeout/cancel never revive a stream.
    const socket = channel.socket as RuntimeSocket & {readyState: number}
    if (message.action === "opened" && socket.readyState === 0) {
      if (channel.timer !== undefined) this.timers.clear(channel.timer)
      channel.timer = undefined
      socket.readyState = 1
      this.observe("opened", channel.sessionId, message.streamId)
      socket.onopen?.({})
    } else if (message.action === "data" && socket.readyState === 1 && typeof message.data === "string" && message.data.length <= MAX_MESSAGE) {
      if (channel.first) {channel.first = false; this.observe("first_message", channel.sessionId, message.streamId)}
      socket.onmessage?.({data: message.data})
    } else if (message.action === "closed") {
      this.finish(message.streamId, typeof message.code === "number" ? message.code : 4503, "remote_closed", false)
    } else this.finish(message.streamId, 4400, "invalid_stream_message", true)
    return true
  }

  close() {
    this.closed = true
    for (const id of [...this.channels.keys()]) this.finish(id, 4503, "device_closed", false)
  }
  private finish(id: string, code: number, reason: string, notify: boolean) {
    const channel = this.channels.get(id)
    if (!channel) return
    this.channels.delete(id)
    if (channel.timer !== undefined) this.timers.clear(channel.timer)
    const socket = channel.socket as RuntimeSocket & {readyState: number}
    socket.readyState = 3
    if (notify && !this.closed) {try {this.send({type: "guardian_stream", action: "close", streamId: id})} catch {}}
    this.observe("closed", channel.sessionId, id)
    channel.socket.onclose?.({code, reason})
  }
  private observe(phase: string, session: string, id: string) {
    try {this.trace(phase, session, id)} catch { /* Diagnostics never own transport. */ }
  }
}
