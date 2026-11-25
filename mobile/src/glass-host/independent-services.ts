export interface IdentityStorage {
  getString(key: string): string | undefined
  set(key: string, value: string): void
}

export class ServiceNotConfiguredError extends Error {
  readonly code = "SERVICE_NOT_CONFIGURED"
  constructor(service: string) {
    super(`Independent Glass service is not configured: ${service}`)
    this.name = "ServiceNotConfiguredError"
  }
}

/** Device identity is persistent local data, never a remote bearer credential. */
export class LocalPlatformIdentity {
  private value: string | undefined
  constructor(private storage: IdentityStorage, private uuid: () => string) {}
  get(): string {
    if (this.value) return this.value
    const existing = this.storage.getString("installation-id")
    if (existing) return (this.value = existing)
    const id = `aios-local-${this.uuid()}`
    this.storage.set("installation-id", id)
    // Do not publish an identity if persistence failed: otherwise application
    // data would appear to vanish after the next process restart.
    if (this.storage.getString("installation-id") !== id) throw new Error("Local identity could not be persisted")
    return (this.value = id)
  }
}
