/** Optional Host authority, in addition to the existing manifest/local-user policy. */
export type AuthorizationContext = {phase: "request" | "result" | "stream" | "active"; operation: string; useId: string}
export type AsyncAuthorization = (owner: string, required: readonly string[], context: AuthorizationContext) => Promise<boolean> | undefined

type Work = {required: readonly string[]; context: AuthorizationContext; accept: () => void; reject: (message: string) => void}
type State = {managed: boolean; revision: number; pending: number; active: Set<string>; timer?: unknown; checking: boolean; stopping?: Promise<void>; queues: Map<string, {latest?: Work}>}
export class MiniappAsyncAuthorization<Scope extends object> {
  private states = new WeakMap<Scope, State>()
  constructor(private readonly deps: {
    authorize: AsyncAuthorization
    current(owner: string, scope: Scope): boolean
    revoke(owner: string, scope: Scope, permissions: readonly string[]): Promise<void>
    timers: {setTimeout(fn: () => void, ms: number): unknown; clearTimeout(timer: unknown): void}
  }) {}
  private state(scope: Scope): State {
    let state = this.states.get(scope)
    if (!state) this.states.set(scope, state = {managed: false, revision: 0, pending: 0, active: new Set(), checking: false, queues: new Map()})
    return state
  }
  revision(scope: Scope): number {return this.state(scope).revision}
  managed(scope: Scope): boolean {return this.states.get(scope)?.managed === true}
  invalidate(scope: Scope): void {
    const state = this.state(scope)
    state.revision++; state.active.clear(); state.queues.clear()
    if (state.timer !== undefined) this.deps.timers.clearTimeout(state.timer)
    state.timer = undefined
  }
  private revoke(owner: string, scope: Scope, state: State, required: readonly string[]): void {
    this.invalidate(scope)
    // New requests await resource cleanup; in-flight native starts are cancelled by their coordinators.
    const cleanup = Promise.resolve(state.stopping).then(() => this.deps.current(owner, scope) ? this.deps.revoke(owner, scope, required) : undefined)
    state.stopping = cleanup
    // A failed cleanup keeps subsequent sensitive requests closed; teardown reporting is owned by the engine.
    void cleanup.then(() => {if (state.stopping === cleanup) state.stopping = undefined}, () => undefined)
  }
  check(owner: string, scope: Scope, required: readonly string[], context: AuthorizationContext,
    accept: () => void, reject: (message: string) => void, streamKey?: string): void {
    if (!this.deps.current(owner, scope)) {reject("Experience instance changed"); return}
    if (!required.length) {accept(); return}
    const state = this.state(scope), work = {required, context, accept, reject}
    const queue = streamKey ? state.queues.get(streamKey) : undefined
    if (queue) {queue.latest = work; return} // One in flight and one newest sample, never an unbounded audio queue.
    this.run(owner, scope, state, work, streamKey)
  }
  private run(owner: string, scope: Scope, state: State, work: Work, streamKey?: string): void {
    const revision = state.revision
    const current = () => this.deps.current(owner, scope) && state.revision === revision
    if (state.pending >= 256) {work.reject("Too many pending permission checks"); return}
    let approval: Promise<boolean> | undefined
    try {approval = this.deps.authorize(owner, work.required, work.context)} catch (error) {approval = Promise.reject(error)}
    // Ordinary Apps and unrelated permissions preserve the synchronous engine path.
    if (approval === undefined) {
      if (!state.managed) {if (current()) work.accept(); return}
      // A running Experience losing its installation/mapping must not become an ordinary App.
      approval = Promise.resolve(false)
    }
    state.managed = true
    state.pending++
    const queue: {latest?: Work} = {}
    if (streamKey) state.queues.set(streamKey, queue)
    void (async () => {
      let allowed = false, message = "Experience sensor permission is no longer available"
      try {
        allowed = await approval
        if (state.stopping) {
          await state.stopping
          if (current()) allowed = await this.deps.authorize(owner, work.required, work.context) === true
        }
      } catch (error) {allowed = false; message = error instanceof Error ? error.message : message}
      if (!this.deps.current(owner, scope)) {work.reject("Experience instance changed"); return}
      if (!current()) {work.reject(message); return}
      if (!allowed) {this.revoke(owner, scope, state, work.required); work.reject(message); return}
      if (work.context.phase === "request") {
        work.required.forEach(permission => state.active.add(permission))
        this.watch(owner, scope, state)
      }
      work.accept()
    })().finally(() => {
      state.pending--
      if (streamKey && state.queues.get(streamKey) === queue) {
        state.queues.delete(streamKey)
        if (queue.latest && current()) this.run(owner, scope, state, queue.latest, streamKey)
      }
    })
  }
  private watch(owner: string, scope: Scope, state: State): void {
    if (state.timer !== undefined || state.checking || !state.active.size) return
    state.timer = this.deps.timers.setTimeout(() => {
      state.timer = undefined
      if (!this.deps.current(owner, scope)) return
      const revision = state.revision, required = [...state.active]
      state.checking = true
      // Stable id deduplicates usage accounting; this probe grants no sample or cached authority.
      let approval: Promise<boolean> | undefined
      try {approval = this.deps.authorize(owner, required, {phase: "active", operation: "sensor-resource", useId: "active-resource"})}
      catch {approval = Promise.resolve(false)}
      void Promise.resolve(approval).then(allowed => {
        if (this.deps.current(owner, scope) && revision === state.revision && allowed !== true)
          this.revoke(owner, scope, state, required)
      }).catch(() => {
        if (this.deps.current(owner, scope) && revision === state.revision) this.revoke(owner, scope, state, required)
      }).finally(() => {state.checking = false; if (this.deps.current(owner, scope)) this.watch(owner, scope, state)})
    }, 1000)
  }
}
