import {createManifest, type Permission} from "../../../aios/packages/glass-contract/src/index.js"

type Id = Permission["id"]
export interface PermissionStore {
  load(): string[]
  save(ids: string[]): void
}
export interface PermissionEnvironment {
  check(id: Id): Promise<boolean>
  request(id: Id): Promise<boolean>
}
/** Host consent is separate from Android permission. Neither grants the other. */
export class HostPermissions {
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => {this.listeners.add(listener); return () => {this.listeners.delete(listener)}}
  private notify() {for (const listener of this.listeners) {try {listener()} catch { /* Observers cannot alter consent commits. */ }}}
  private consent: Set<string>
  private states = new Map<Id, Permission["state"]>()
  private revision = 0
  private grantsInProgress = 0
  constructor(private storage: PermissionStore, private environment: PermissionEnvironment) {
    this.consent = new Set(storage.load())
  }
  snapshot(): Permission[] {
    return createManifest().permissions.map((p) => ({...p, state: this.states.get(p.id) ?? "unknown"}))
  }
  /** Re-check an existing consent at use time; a companion may become ready after Host startup. */
  async isGranted(id: Id): Promise<boolean> {
    if (!this.consent.has(id)) return false
    const revision = this.revision
    const allowed = await this.environment.check(id)
    if (revision !== this.revision || !this.consent.has(id)) return false
    this.states.set(id, allowed ? "granted" : "denied")
    this.notify()
    return allowed
  }
  async refresh(): Promise<void> {
    // Returning from the system/companion consent activity must not cancel its own grant.
    if (this.grantsInProgress) return
    const revision = ++this.revision
    const next = await Promise.all(
      createManifest().permissions.map(
        async (p) =>
          [
            p.id,
            this.consent.has(p.id) ? ((await this.environment.check(p.id)) ? "granted" : "denied") : "unknown",
          ] as const,
      ),
    )
    if (revision === this.revision) {
      for (const [id, state] of next) this.states.set(id, state)
      this.notify()
    }
  }
  async grant(ids: Id[]): Promise<boolean> {
    const revision = ++this.revision
    this.grantsInProgress++
    try {
      for (const id of ids) {
        const allowed = await this.environment.request(id)
        if (revision !== this.revision) return false
        this.states.set(id, allowed ? "granted" : "denied")
        if (allowed) this.consent.add(id)
        else this.consent.delete(id)
        this.notify()
        this.storage.save([...this.consent])
        if (!allowed) return false
      }
      return true
    } finally {
      this.grantsInProgress--
    }
  }
  revoke(ids: Id[]): void {
    this.revision++
    for (const id of ids) {
      this.consent.delete(id)
      this.states.set(id, "denied")
    }
    this.notify()
    this.storage.save([...this.consent])
  }
}
