import type {X3Link} from "./session"
import {MAX_REQUEST_BYTES, X3Error, X3_NOTIFY, X3_SERVICE, X3_WRITE} from "./wire"

type Subscription = {remove(): void}
export interface X3BleNative {
  isStarted(): Promise<boolean>
  start(options: {showAlert: boolean}): Promise<void>
  getBondedPeripherals(): Promise<{id: string}[]>
  connect(id: string): Promise<void>
  disconnect(id: string, force: boolean): Promise<void>
  retrieveServices(id: string): Promise<{characteristics?: {service: string; characteristic: string; properties: {Write?: string; WriteWithoutResponse?: string; Notify?: string}}[]}>
  refreshCache?(id: string): Promise<boolean>
  requestMTU(id: string, mtu: number): Promise<number>
  requestConnectionPriority?(id: string, priority: 0 | 1 | 2): Promise<boolean>
  startNotification(id: string, service: string, characteristic: string): Promise<void>
  write(id: string, service: string, characteristic: string, bytes: number[], maxByteSize: number): Promise<void>
  writeWithoutResponse?(id: string, service: string, characteristic: string, bytes: number[], maxByteSize: number): Promise<void>
  onDidUpdateValueForCharacteristic(callback: (event: {peripheral: string; service: string; characteristic: string; value: number[]}) => void): Subscription
  onDisconnectPeripheral(callback: (event: {peripheral: string}) => void): Subscription
}
export interface X3BleOptions {
  timeoutMs?: number
  /** Omit to keep the safe 20-byte ATT payload. A failed negotiation closes the link. */
  mtu?: number
  /** Android connection hint; acceptance is not proof of negotiated throughput. */
  connectionPriority?: 0 | 1 | 2
  schedule?: (callback: () => void, ms: number) => () => void
  /** First pairing only: UI waits for the user to confirm on glasses, then explicitly continues.
   * This gate is not authorization; the glasses still check their own stored owner. */
  beforeSubscribe?: () => Promise<void>
}
const initializations = new WeakMap<object, Promise<void>>()
const owners = new WeakMap<X3BleNative, Set<string>>()
const key = (value: string) => value.toLowerCase()
export function initializeX3Ble(native: Pick<X3BleNative, "isStarted" | "start">): Promise<void> {
  let task = initializations.get(native)
  if (!task) {
    task = Promise.resolve().then(async () => {if (!await native.isStarted()) await native.start({showAlert: false})})
    initializations.set(native, task)
    void task.finally(() => initializations.delete(native)).catch(() => {})
  }
  return task
}

/** Selected, already bonded peripheral only. Bond is necessary, not proof of the glasses-side
 * physical confirmation: that authorization remains enforced by encrypted server characteristics.
 * Waiters: setup and writes await bounded native operations. At most eight frames queue; each
 * ATT write completes before submitting another. BLE/main-thread resources remain shared with Meta.
 * Existing callers that invoke native.start directly are outside this initialization lock and must
 * not run concurrently with X3 setup (PermissionsUtils/gallerySyncService integration limitation).
 */
export class X3BleLink implements X3Link {
  readonly ready: Promise<void>
  private closed = false
  private connected = false
  private payload = 20
  private commandWrites = false
  private pendingWrites = 0
  private tail: Promise<void> = Promise.resolve()
  private closeTask?: Promise<void>
  private connectTask?: Promise<void>
  private subscriptions: Subscription[] = []
  private listener?: {data(chunk: Uint8Array): void; lost(): void}
  private aborters = new Set<() => void>()
  private readonly timeout: number
  private readonly schedule: NonNullable<X3BleOptions["schedule"]>
  constructor(private native: X3BleNative, readonly peripheralId: string, options: X3BleOptions = {}) {
    this.timeout = options.timeoutMs ?? 10000
    this.schedule = options.schedule ?? ((callback, ms) => {const timer = setTimeout(callback, ms); return () => clearTimeout(timer)})
    if (!peripheralId.trim() || !Number.isFinite(this.timeout) || this.timeout <= 0 ||
      (options.mtu !== undefined && (!Number.isInteger(options.mtu) || options.mtu < 23 || options.mtu > 517)) ||
      (options.connectionPriority !== undefined && ![0, 1, 2].includes(options.connectionPriority)))
      throw new X3Error("invalid_link_options")
    let active = owners.get(native)
    if (!active) {active = new Set(); owners.set(native, active)}
    if (active.has(key(peripheralId))) throw new X3Error("link_in_use")
    active.add(key(peripheralId))
    this.ready = this.open(options.mtu, options.beforeSubscribe, options.connectionPriority).catch(error => {void this.disconnect().catch(() => {}); throw error})
    // A caller may close during setup and await ready later.
    void this.ready.catch(() => {})
  }
  private assertOpen() {if (this.closed) throw new X3Error("disconnected")}
  private async operation<T>(action: () => Promise<T>, timeout = this.timeout, disconnectOnFailure = true): Promise<T> {
    this.assertOpen()
    return new Promise<T>((resolve, reject) => {
      let done = false
      const finish = (error?: unknown, value?: T) => {
        if (done) return
        done = true; cancelTimer(); this.aborters.delete(abort)
        if (error) reject(error); else resolve(value as T)
      }
      const abort = () => finish(new X3Error("disconnected"))
      const cancelTimer = this.schedule(() => {
        finish(new X3Error("transport_timeout"))
        if (disconnectOnFailure) void this.disconnect().catch(() => {})
      }, timeout)
      this.aborters.add(abort)
      Promise.resolve().then(() => {this.assertOpen(); return action()}).then(value => {
        if (this.closed) finish(new X3Error("disconnected")); else finish(undefined, value)
      }, () => {finish(new X3Error("transport_error")); if (disconnectOnFailure) void this.disconnect().catch(() => {})})
    })
  }
  private async open(mtu?: number, beforeSubscribe?: () => Promise<void>, priority?: 0 | 1 | 2) {
    await this.operation(() => initializeX3Ble(this.native))
    const bonded = await this.operation(() => this.native.getBondedPeripherals())
    if (!bonded.some(device => key(device.id) === key(this.peripheralId))) throw new X3Error("bond_required")
    await this.operation(() => {
      // A native connect completion arriving after close must not resurrect this link.
      this.connectTask = this.native.connect(this.peripheralId).then(async () => {
        if (this.closed) await this.native.disconnect(this.peripheralId, true)
      })
      return this.connectTask
    })
    this.subscriptions.push(this.native.onDisconnectPeripheral(event => {
      if (key(event.peripheral) === key(this.peripheralId)) void this.disconnect().catch(() => {})
    }))
    const hasBridge = (info: Awaited<ReturnType<X3BleNative["retrieveServices"]>>) => {
      const chars = info.characteristics?.filter(c => key(c.service) === X3_SERVICE) ?? []
      return chars.some(c => key(c.characteristic) === X3_WRITE && c.properties.Write) &&
        chars.some(c => key(c.characteristic) === X3_NOTIFY && c.properties.Notify)
    }
    const hasCommandWrite = (info: Awaited<ReturnType<X3BleNative["retrieveServices"]>>) =>
      !!info.characteristics?.some(c => key(c.service) === X3_SERVICE &&
        key(c.characteristic) === X3_WRITE && c.properties.WriteWithoutResponse)
    let cacheRefreshed = false
    let info = await this.operation(() => this.native.retrieveServices(this.peripheralId))
    // Bridge is a dynamic GATT server. Android can return a cached table from
    // when its Activity was stopped. Recover this selected link once, without
    // touching bonds, restarting Bluetooth, or relaxing characteristic checks.
    // The UUIDs remain the same when Bridge adds command-write support. Refresh
    // that selected peer's old properties once, as with stale service handles.
    if ((!hasBridge(info) || (!!this.native.writeWithoutResponse && !hasCommandWrite(info))) && this.native.refreshCache) {
      cacheRefreshed = true
      const refresh = this.native.refreshCache.bind(this.native)
      if (await this.operation(() => refresh(this.peripheralId)))
        info = await this.operation(() => this.native.retrieveServices(this.peripheralId))
    }
    if (!hasBridge(info)) throw new X3Error("missing_characteristics")
    if (mtu !== undefined) {
      const actual = await this.operation(() => this.native.requestMTU(this.peripheralId, mtu))
      if (!Number.isInteger(actual) || actual < 23) throw new X3Error("invalid_mtu")
      this.payload = Math.min(actual - 3, 512)
    }
    if (beforeSubscribe) await this.operation(beforeSubscribe, 60000)
    if (priority !== undefined && this.native.requestConnectionPriority) {
      // Setup waits once for a native acknowledgement, bounded by the existing
      // operation deadline. Refusal keeps the working link; timeout/close still
      // terminates setup. No polling, per-frame wait or shared Meta state.
      const accepted = await this.operation(async () => {
        try {return await this.native.requestConnectionPriority!(this.peripheralId, priority)}
        catch {return false}
      })
      console.info("AIOS_X3_BLE_PRIORITY", {requested: priority, accepted})
    }
    this.subscriptions.push(this.native.onDidUpdateValueForCharacteristic(event => {
      if (this.closed || !this.connected || key(event.peripheral) !== key(this.peripheralId) ||
        key(event.service) !== X3_SERVICE || key(event.characteristic) !== X3_NOTIFY) return
      if (event.value.length > 512 || event.value.some(v => !Number.isInteger(v) || v < 0 || v > 255)) {
        void this.disconnect().catch(() => {}); return
      }
      // Before session.listen/hello no application data is expected; discard rather than buffer.
      try {this.listener?.data(new Uint8Array(event.value))} catch {void this.disconnect().catch(() => {})}
    }))
    // A dynamic Bridge may retain the same UUIDs while Android has stale ATT
    // handles. Only INVALID_HANDLE permits one cache refresh before hello;
    // authentication failures and ordinary transport errors still close the link.
    const subscribed = await this.operation(async () => {
      try {
        await this.native.startNotification(this.peripheralId, X3_SERVICE, X3_NOTIFY)
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!cacheRefreshed && this.native.refreshCache && message === "Error writing descriptor status=1") return false
        throw error
      }
    })
    if (!subscribed) {
      cacheRefreshed = true
      const refresh = this.native.refreshCache!.bind(this.native)
      if (!await this.operation(() => refresh(this.peripheralId))) throw new X3Error("transport_error")
      info = await this.operation(() => this.native.retrieveServices(this.peripheralId))
      if (!hasBridge(info)) throw new X3Error("missing_characteristics")
      await this.operation(() => this.native.startNotification(this.peripheralId, X3_SERVICE, X3_NOTIFY))
    }
    this.commandWrites = !!this.native.writeWithoutResponse && hasCommandWrite(info)
    console.info("AIOS_X3_WRITE_MODE", {mode: this.commandWrites ? "command" : "request"})
    this.assertOpen(); this.connected = true
  }
  listen(data: (chunk: Uint8Array) => void, lost: () => void): () => void {
    this.assertOpen()
    if (this.listener) throw new X3Error("listener_in_use")
    const listener = {data, lost}; this.listener = listener
    return () => {if (this.listener === listener) this.listener = undefined}
  }
  write(bytes: Uint8Array): Promise<void> {
    if (this.closed || !this.connected) return Promise.reject(new X3Error("not_ready"))
    if (!bytes.length || bytes.length > MAX_REQUEST_BYTES + 4) return Promise.reject(new X3Error("frame_too_large"))
    if (this.pendingWrites >= 8) return Promise.reject(new X3Error("busy"))
    this.pendingWrites++
    const copy = bytes.slice()
    const previous = this.tail
    let expired = false, started = false
    // Keep serialization attached to the real native completion, even after the
    // caller stops waiting. Releasing this tail on a timer could interleave two
    // length-prefixed frames or give an old callback to a newer write.
    const task = (async () => {
      await previous
      if (expired) return // An unsent, expired frame has no remote side effect.
      this.assertOpen()
      started = true
      for (let offset = 0; offset < copy.length; offset += this.payload) {
        this.assertOpen()
        const fragment = Array.from(copy.subarray(offset, offset + this.payload))
        await this.completeWrite(fragment)
      }
    })().finally(() => {this.pendingWrites--})
    this.tail = task.catch(error => {
      // An actual native failure may leave a partial protocol frame. A caller's
      // timeout is different: it does not establish a broken transport.
      if (!this.closed) void this.disconnect().catch(() => {})
    })
    return this.operation(() => task, this.timeout, false).catch(error => {
      if (error instanceof X3Error && error.code === "transport_timeout") {
        expired = true
        console.warn("AIOS_X3_WRITE_WAIT", {phase: started ? "native_completion_pending" : "queue_expired"})
      }
      throw error
    })
  }
  private completeWrite(fragment: number[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const abort = () => {this.aborters.delete(abort); reject(new X3Error("disconnected"))}
      this.aborters.add(abort)
      Promise.resolve().then(() => {
        this.assertOpen()
        // Bridge already returns a session/request-bound application response.
        // Prefer commands on peers advertising them: a missing ATT Write Response
        // otherwise makes Android tear down the entire bearer after its own timer.
        const write = this.commandWrites ? this.native.writeWithoutResponse! : this.native.write
        return write.call(this.native, this.peripheralId, X3_SERVICE, X3_WRITE, fragment, this.payload)
      }).then(() => {this.aborters.delete(abort); resolve()}, () => {
        this.aborters.delete(abort); reject(new X3Error("transport_error"))
      })
    })
  }
  disconnect(): Promise<void> {
    if (this.closeTask) return this.closeTask
    this.closed = true; this.connected = false
    const listener = this.listener; this.listener = undefined
    for (const abort of this.aborters) abort()
    for (const subscription of this.subscriptions.splice(0)) {try {subscription.remove()} catch { /* Still disconnect native queue. */ }}
    // Publish the task before notifying consumers, which may recursively close their session.
    this.closeTask = new Promise<void>((resolve, reject) => {
      const cancel = this.schedule(() => reject(new X3Error("disconnect_timeout")), this.timeout)
      Promise.resolve().then(() => this.native.disconnect(this.peripheralId, true)).then(() => {cancel(); resolve()}, () => {cancel(); reject(new X3Error("disconnect_failed"))})
    })
    // Keep ownership while an old native connect can still complete and issue cleanup.
    void Promise.all([this.closeTask, this.connectTask?.catch(() => {})]).then(() => owners.get(this.native)?.delete(key(this.peripheralId)), () => {})
    try {listener?.lost()} catch { /* Consumer cannot prevent cleanup. */ }
    return this.closeTask
  }
}
export const createX3BleLink = (native: X3BleNative, peripheralId: string, options?: X3BleOptions) => new X3BleLink(native, peripheralId, options)
export async function connectX3BleLink(native: X3BleNative, peripheralId: string, options?: X3BleOptions): Promise<X3BleLink> {
  const link = createX3BleLink(native, peripheralId, options)
  await link.ready
  return link
}
