/** Bounded phone ingress. Loss is observable; capture never blocks the device callback. */
export class AudioIngress {
  private queue: Array<{stream: string; data: Record<string, unknown>; bytes: number}> = []
  private bytes = 0
  private timer: number | null = null
  private sequence = 0
  private dropped = 0
  private generation = 0
  private reportedDropped = 0
  constructor(
    private emit: (stream: string, data: Record<string, unknown>) => void,
    private later: (fn: () => void) => number,
    private cancel: (id: number) => unknown,
  ) {}
  push(stream: string, data: Record<string, unknown>, bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 65536) {
      this.loss()
      this.schedule()
      return
    }
    while (this.queue.length >= 64 || this.bytes + bytes > 262144) {
      this.bytes -= this.queue.shift()!.bytes
      this.loss()
    }
    this.queue.push({stream, data: {...data, sequence: ++this.sequence, timestamp: Date.now()}, bytes})
    this.bytes += bytes
    this.schedule()
  }
  private schedule() {
    if (this.timer !== null) return
    const generation = this.generation
    this.timer = this.later(() => {
      if (generation !== this.generation) return
      this.timer = null
      const batch = this.queue.splice(0)
      this.bytes = 0
      for (const item of batch) {
        if (generation !== this.generation) return
        this.emit(item.stream, item.data)
      }
      if (this.dropped !== this.reportedDropped && generation === this.generation) {
        this.reportedDropped = this.dropped
        this.emit("mic_health", {reason: "ingress_overflow", droppedChunks: this.dropped})
      }
    })
  }
  private loss() {
    this.dropped++
  }
  snapshot() {
    return {queued: this.queue.length, bytes: this.bytes, dropped: this.dropped, sequence: this.sequence}
  }
  stop() {
    this.generation++
    if (this.timer !== null) this.cancel(this.timer)
    this.timer = null
    this.queue = []
    this.bytes = 0
  }
}
