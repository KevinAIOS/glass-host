/**
 * Reporting phone-side signal readings to the backend (Reality Runtime, lane B).
 *
 * It goes over the existing device WebSocket as `{type: "signals", readings}`;
 * the Gateway forwards it to POST /api/v1/reality/signals. The in-memory
 * reporter stays as the mirror the phone reads for diagnostics.
 */
import type {SignalReading} from "../contracts"
import type {SignalHub} from "./hub"

export interface SignalReporter {
  report(readings: SignalReading[]): void
}

export type SignalsMessage = {schema_version: "v1alpha"; type: "signals"; readings: SignalReading[]}

/** Keeps the latest batches so the phone can show what would have been sent. */
export class MemorySignalReporter implements SignalReporter {
  readonly batches: SignalReading[][] = []
  constructor(private readonly keep = 64) {}
  report(readings: SignalReading[]) {
    this.batches.push(readings)
    while (this.batches.length > this.keep) this.batches.shift()
  }
  latest(): SignalReading[] {
    const byId = new Map<string, SignalReading>()
    for (const batch of this.batches) for (const reading of batch) byId.set(reading.signal, reading)
    return [...byId.values()]
  }
}

/** Sends over the connector device socket; `send` returns false while the socket is closed and the batch is retried later. */
export class SocketSignalReporter implements SignalReporter {
  private pending = new Map<string, SignalReading>()
  constructor(private readonly send: (message: SignalsMessage) => boolean) {}
  report(readings: SignalReading[]) {
    for (const reading of readings) this.pending.set(reading.signal, reading)
    this.flush()
  }
  flush() {
    if (!this.pending.size) return
    const readings = [...this.pending.values()]
    if (this.send({schema_version: "v1alpha", type: "signals", readings})) this.pending.clear()
  }
}

/**
 * Coalesces hub changes into one report per window. Unchanged readings are
 * never repeated; a full snapshot goes out when `resync()` is called (after a
 * reconnect, for example).
 */
export class SignalUplink {
  private pending = new Map<string, SignalReading>()
  private timer?: unknown
  private stop?: () => void
  constructor(
    private readonly hub: SignalHub,
    public reporter: SignalReporter,
    private readonly timers: {setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void},
    private readonly windowMs = 500,
  ) {}
  start() {
    if (this.stop) return
    this.stop = this.hub.subscribe(reading => this.queue(reading))
  }
  close() {
    this.stop?.(); this.stop = undefined
    if (this.timer !== undefined) {this.timers.clearTimeout(this.timer); this.timer = undefined}
    this.pending.clear()
  }
  /** Send everything the hub knows, e.g. after the backend reconnects. */
  resync() {
    for (const reading of this.hub.readings()) if (reading.available || reading.unavailable_reason !== "no_data_yet") this.pending.set(reading.signal, reading)
    this.flush()
  }
  private queue(reading: SignalReading) {
    this.pending.set(reading.signal, reading)
    if (this.timer === undefined) this.timer = this.timers.setTimeout(() => {this.timer = undefined; this.flush()}, this.windowMs)
  }
  private flush() {
    if (!this.pending.size) return
    const readings = [...this.pending.values()]
    this.pending.clear()
    this.reporter.report(readings)
  }
}
