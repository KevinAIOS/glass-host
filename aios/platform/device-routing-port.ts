import {platformError, type Command, type Device} from "../packages/glass-contract/src/index.js"
import type {PlatformPort, EventBody, KnownDevice} from "./facade"

export type DeviceRoute = "mentra" | "meta" | "x3"
const PROFILE_ROUTES: Partial<Record<Device["profile"], DeviceRoute>> = {
  "aios.device.simulator": "mentra",
  "aios.device.camera-audio-reference": "mentra",
  "aios.device.meta-rayban": "meta",
  "aios.device.rayneo-x3-pro": "x3",
}

/** Device adapters share the platform facade; a Meta command can never reach a different paired SKU.
 * Only route switching and resume wait for old adapter teardown/start completion. Ordinary commands
 * do not enqueue behind that transition: they fail busy. The adapter owns native operation deadlines;
 * this barrier prevents a timed-out/cancelled lifecycle from touching a later adapter incarnation. */
export class DeviceRoutingPort<Route extends DeviceRoute = "mentra" | "meta"> implements PlatformPort {
  private active: Route
  private subscription = () => {}
  private callbacks?: [(body: EventBody) => void, () => void, () => void]
  private running = false
  private generation = 0
  private starting?: Promise<void>
  private switching?: Promise<boolean>
  private stopping: Promise<void> = Promise.resolve()
  private stops = new Map<Route, Promise<void>>()
  private cleanupRevision = 0
  /** Also observable when the parent PlatformPort.stop() caller does not await its return value. */
  cleanupError: unknown = null
  constructor(
    private ports: Record<Route, PlatformPort>,
    private storage: {load(): Route; save(value: Route): void},
  ) {
    this.active = storage.load()
  }
  get selectedPort() {
    return this.active
  }
  start(): Promise<void> {
    if (this.running) return this.starting ?? Promise.resolve()
    this.running = true
    const generation = ++this.generation, previousStop = this.stopping
    const task = (async () => {
      // A previous adapter start can settle after native stop. Drain that lifecycle and its
      // final cleanup before reusing the adapter, so stale cleanup cannot stop a new session.
      await previousStop
      if (!this.current(generation)) return
      if (await this.startRoute(this.active, generation)) this.bind()
    })()
    this.starting = task
    void task.then(() => {if (this.starting === task) this.starting = undefined}, () => {
      if (this.starting === task) this.starting = undefined
    })
    return task
  }
  stop(): Promise<void> {
    this.running = false
    ++this.generation
    this.unbind()
    const revision = this.cleanupRevision
    const direct = this.stopRoute(this.active)
    const work = [this.stopping, this.starting, this.switching, direct].filter(Boolean)
    const task = Promise.allSettled(work).then(results => {
      // All old lifecycle continuations have finished before restart is permitted.
      // Startup/route failure is not itself a cleanup failure; stop failures remain visible.
      if (this.cleanupRevision !== revision) throw this.cleanupError
      const previousFailure = results[0]
      if (previousFailure?.status === "rejected") throw previousFailure.reason
    })
    this.stopping = task
    void task.catch(() => {})
    return task
  }
  foreground() {
    return this.ports[this.active].foreground?.() ?? Promise.resolve()
  }
  async snapshot() {
    const active = this.active
    const snapshot = await this.ports[active].snapshot()
    // Read dormant adapters' local pairing records, never their native snapshots.
    // No extra Bluetooth/network wait is added to the active device's status path.
    const known = new Map<string, KnownDevice>()
    for (const route of Object.keys(this.ports) as Route[]) {
      for (const device of this.ports[route].savedDevices?.() ?? [])
        known.set(device.id, {...device, available: false, battery: null, charging: null})
    }
    for (const device of snapshot.known ?? []) known.set(device.id, device)
    if (snapshot.device) known.set(snapshot.device.id, {
      battery: null, charging: null, ...known.get(snapshot.device.id),
      ...snapshot.device, available: snapshot.connection.state === "connected",
    })
    return {...snapshot, known: [...known.values()]}
  }
  simulateInput() {
    return this.ports[this.active].simulateInput()
  }
  listen(...callbacks: [(body: EventBody) => void, () => void, () => void]) {
    this.callbacks = callbacks
    this.bind()
    return () => {
      if (this.callbacks === callbacks) {
        this.unbind()
        this.callbacks = undefined
      }
    }
  }
  private bind() {
    this.unbind()
    if (this.running && this.callbacks) this.subscription = this.ports[this.active].listen(...this.callbacks)
  }
  private unbind() {
    const unsubscribe = this.subscription
    this.subscription = () => {}
    unsubscribe()
  }
  private current(generation: number) {return this.running && generation === this.generation}
  private stopRoute(route: Route): Promise<void> {
    const pending = this.stops.get(route)
    if (pending) return pending
    let task: Promise<void>
    try {task = Promise.resolve(this.ports[route].stop())} catch (error) {task = Promise.reject(error)}
    task = task.catch(error => {this.cleanupError = error; ++this.cleanupRevision; throw error})
    this.stops.set(route, task)
    void task.then(() => {if (this.stops.get(route) === task) this.stops.delete(route)}, () => {
      if (this.stops.get(route) === task) this.stops.delete(route)
    })
    return task
  }
  private async startRoute(route: Route, generation: number): Promise<boolean> {
    try {await this.ports[route].start()} catch (error) {
      if (this.current(generation)) throw error
      await this.stopRoute(route)
      return false
    }
    if (this.current(generation)) return true
    // Some native starts finish after their earlier stop. Release them again, before the
    // stopping barrier permits any new lifecycle to start this same adapter.
    await this.stopRoute(route)
    return false
  }
  private async switchRoute(next: Route, generation: number): Promise<boolean> {
    const previous = this.active
    this.unbind()
    await this.stopRoute(previous)
    if (!this.current(generation)) return false
    this.active = next
    try {
      this.storage.save(next)
      if (!this.current(generation)) return false
      if (!await this.startRoute(next, generation)) return false
      this.bind()
      return true
    } catch (error) {
      await this.stopRoute(next)
      if (!this.current(generation)) return false
      this.active = previous
      this.storage.save(previous)
      if (!this.current(generation)) return false
      if (!await this.startRoute(previous, generation)) return false
      this.bind()
      throw error
    }
  }
  async execute(command: Command) {
    const generation = this.generation
    const stale = () => ({ok: false as const, error: platformError("aios.error.stale_session", command.correlation_id)})
    if (!this.running) return stale()
    if (this.switching) return {ok: false as const, error: platformError("aios.error.busy", command.correlation_id)}
    if (command.name === "aios.discovery.start" || command.name === "aios.device.pair") {
      const profile = command.name === "aios.discovery.start" ? command.payload.profile : command.payload.device.profile
      const requested = PROFILE_ROUTES[profile]
      // Unknown or uninstalled adapters must not stop Meta or fall through to Mentra.
      if (!requested || !Object.prototype.hasOwnProperty.call(this.ports, requested))
        return {ok: false as const, error: platformError("aios.error.unsupported_capability", command.correlation_id)}
      const next = requested as Route
      if (next !== this.active) {
        const task = this.switchRoute(next, generation)
        this.switching = task
        try {
          if (!await task) return stale()
        } finally {if (this.switching === task) this.switching = undefined}
      }
    }
    if (!this.current(generation)) return stale()
    const result = await this.ports[this.active].execute(command)
    return this.current(generation) ? result : stale()
  }
}
