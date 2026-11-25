import {initializeX3Ble, type X3BleNative, type X3BleOptions} from "./ble-link"
import {X3Error, X3_SERVICE} from "./wire"

export type X3Candidate = {id: string; name: string; rssi?: number}
type Advert = {id: string; name?: string | null; rssi?: number; advertising?: {serviceUUIDs?: string[]; localName?: string}}
export interface X3DiscoveryNative extends Pick<X3BleNative, "isStarted" | "start" | "getBondedPeripherals"> {
  isScanning(): Promise<boolean>
  scan(options: {serviceUUIDs: string[]; seconds: number; allowDuplicates: boolean}): Promise<void>
  stopScan(): Promise<void>
  createBond(id: string): Promise<void>
  onDiscoverPeripheral(callback: (event: Advert) => void): {remove(): void}
}
export type X3DiscoveryOptions = {
  seconds?: number
  timeoutMs?: number
  bondTimeoutMs?: number
  schedule?: X3BleOptions["schedule"]
}
const scans = new WeakSet<X3DiscoveryNative>()
const bonds = new WeakSet<X3DiscoveryNative>()

/** One user-initiated scan, then one explicitly selected system pairing. No GATT/media calls.
 * BleManager has a global scanner: reject an already running scan; only stop our own scan.
 * External code can still start a scan outside this guard and must be coordinated by the UI.
 * createBond has no non-destructive cancellation API: timeout means outcome unknown, never
 * "unpaired". Keep its global bond guard until native settles; no removeBond or silent retry.
 */
export class X3Discovery {
  private candidates = new Map<string, X3Candidate>()
  private begun = false
  private stopped = false
  private disposed = false
  private scanIssued = false
  private ownsScan = false
  private scanTask?: Promise<void>
  private stopTask?: Promise<void>
  private remove?: () => void
  private cancelScanTimer?: () => void
  private readonly seconds: number
  private readonly timeout: number
  private readonly bondTimeout: number
  private readonly schedule: NonNullable<X3BleOptions["schedule"]>
  constructor(private native: X3DiscoveryNative, private changed: (candidates: readonly X3Candidate[]) => void, options: X3DiscoveryOptions = {}) {
    this.seconds = options.seconds ?? 10
    this.timeout = options.timeoutMs ?? 5000
    this.bondTimeout = options.bondTimeoutMs ?? 60000
    this.schedule = options.schedule ?? ((callback, ms) => {const id = setTimeout(callback, ms); return () => clearTimeout(id)})
    if (!Number.isInteger(this.seconds) || this.seconds < 1 || this.seconds > 30 ||
      !Number.isFinite(this.timeout) || this.timeout <= 0 || !Number.isFinite(this.bondTimeout) || this.bondTimeout <= 0 || this.bondTimeout > 60000)
      throw new X3Error("invalid_discovery_options")
  }
  private bounded<T>(task: Promise<T>, timeout = this.timeout): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = this.schedule(() => reject(new X3Error("discovery_timeout")), timeout)
      task.then(value => {cancel(); resolve(value)}, () => {cancel(); reject(new X3Error("discovery_failed"))})
    })
  }
  private assertScanning() {if (this.stopped || this.disposed) throw new X3Error("discovery_stopped")}
  async start(): Promise<void> {
    if (this.begun || this.disposed || this.stopped) throw new X3Error("discovery_started")
    this.begun = true
    if (scans.has(this.native)) throw new X3Error("scan_busy")
    scans.add(this.native)
    this.ownsScan = true
    try {
      await this.bounded(initializeX3Ble(this.native)); this.assertScanning()
      if (await this.bounded(this.native.isScanning())) throw new X3Error("scan_busy")
      this.assertScanning()
      const subscription = this.native.onDiscoverPeripheral(event => {
        if (this.stopped || this.disposed || !event.id || event.id.length > 128 ||
          !event.advertising?.serviceUUIDs?.some(uuid => uuid.toLowerCase() === X3_SERVICE)) return
        const id = event.id.toLowerCase()
        if (!this.candidates.has(id) && this.candidates.size >= 64) return
        this.candidates.set(id, {id: event.id, name: (event.name || event.advertising.localName || "X3").slice(0, 128),
          ...(Number.isFinite(event.rssi) ? {rssi: event.rssi} : {})})
        try {this.changed(this.snapshot())} catch { /* UI cannot break scan lifetime. */ }
      })
      this.remove = () => subscription.remove()
      this.scanIssued = true
      this.cancelScanTimer = this.schedule(() => {void this.stop().catch(() => {})}, this.seconds * 1000)
      this.scanTask = this.native.scan({serviceUUIDs: [X3_SERVICE], seconds: this.seconds, allowDuplicates: false}).then(async () => {
        // If scan acknowledgement arrives after cancellation, stop again before releasing ownership.
        if (this.stopped) await this.native.stopScan()
      })
      await this.bounded(this.scanTask); this.assertScanning()
    } catch (error) {await this.stop().catch(() => {}); throw error}
  }
  snapshot(): readonly X3Candidate[] {return [...this.candidates.values()].map(candidate => ({...candidate}))}
  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask
    this.stopped = true; this.cancelScanTimer?.(); this.remove?.(); this.remove = undefined
    const cleanup = this.scanIssued ? Promise.resolve().then(() => this.native.stopScan()) : Promise.resolve()
    this.stopTask = this.bounded(cleanup)
    // Unknown native scan state retains the guard instead of risking a second global scanner.
    void Promise.all([cleanup, this.scanTask]).then(() => {
      if (this.ownsScan) {this.ownsScan = false; scans.delete(this.native)}
    }, () => {})
    return this.stopTask
  }
  async bondSelected(peripheralId: string): Promise<{peripheralId: string; state: "system_bonded"}> {
    if (this.disposed) throw new X3Error("discovery_stopped")
    const candidate = this.candidates.get(peripheralId.toLowerCase())
    if (!candidate) throw new X3Error("candidate_not_found")
    await this.stop()
    if (this.disposed) throw new X3Error("discovery_stopped")
    if (bonds.has(this.native)) throw new X3Error("bond_busy")
    bonds.add(this.native)
    const nativeBond = Promise.resolve().then(() => {
      if (this.disposed) throw new X3Error("discovery_stopped")
      return this.native.createBond(candidate.id)
    })
    void nativeBond.finally(() => bonds.delete(this.native)).catch(() => {})
    await this.bounded(nativeBond, this.bondTimeout)
    if (this.disposed) throw new X3Error("discovery_stopped")
    const bonded = await this.bounded(this.native.getBondedPeripherals())
    if (this.disposed) throw new X3Error("discovery_stopped")
    if (!bonded.some(device => device.id.toLowerCase() === candidate.id.toLowerCase())) throw new X3Error("bond_not_confirmed")
    // Not glasses-authorized: caller next connects, waits for physical confirmation, then hello.
    return {peripheralId: candidate.id, state: "system_bonded"}
  }
  dispose(): Promise<void> {this.disposed = true; return this.stop()}
}
