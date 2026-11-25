import semver from "semver"
import {fail, type PackageManifest} from "./package-format"

export type PackageVersion = {version: string; digest: string; signer: string | null; files: Record<string, string>}
export type ManagedPackage = {
  packageName: string
  name: string
  active: string
  enabled: boolean
  versions: PackageVersion[]
  error?: string
}
export type PackageCandidate = PackageVersion & {manifest: PackageManifest; stage: string}
export type PackageState = {
  schema: 1
  packages: ManagedPackage[]
  removing?: string
  pending?: {before: ManagedPackage | null; after: ManagedPackage; added?: string}
}
export interface PackagePort {
  read(): PackageState
  write(state: PackageState): void
  existing(packageName: string, version?: string): Promise<boolean>
  publish(candidate: PackageCandidate): Promise<void>
  verify(packageName: string, version: PackageVersion): Promise<void>
  select(packageName: string, version: string): Promise<void>
  enable(packageName: string, enabled: boolean): Promise<void>
  remove(packageName: string, version?: string): Promise<void>
  running(packageName: string): boolean
  stop(packageName: string): Promise<void>
  start(packageName: string): Promise<void>
  refresh(): Promise<void>
}

/** Durable intent precedes file/pointer changes; an interrupted change restores the last committed version. */
export class PackageManager {
  private queue: Promise<unknown> = Promise.resolve()
  private listeners = new Set<() => void>()
  constructor(private port: PackagePort) {}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(action)
    this.queue = next.finally(() => {
      for (const listener of this.listeners) {
        try {
          listener()
        } catch (error) {
          console.warn("AIOS registry listener failed", error)
        }
      }
    })
    // A rejected operation remains observable to its caller without leaving an unhandled queue rejection.
    void this.queue.catch(() => {})
    return next
  }
  list(): ManagedPackage[] {
    return this.port.read().packages
  }
  private put(state: PackageState, record: ManagedPackage | null, name: string): PackageState {
    return {schema: 1, packages: [...state.packages.filter((p) => p.packageName !== name), ...(record ? [record] : [])]}
  }
  private async restore(state: PackageState): Promise<void> {
    const pending = state.pending
    if (!pending) return
    const name = pending.after.packageName
    await this.port.enable(name, false)
    await this.port.stop(name)
    if (pending.before) {
      const selected = pending.before.versions.find((v) => v.version === pending.before!.active)
      let restored = {...pending.before, error: undefined} as ManagedPackage
      try {
        if (!selected) fail("invalid_registry")
        await this.port.verify(name, selected)
      } catch {
        restored = {...restored, enabled: false, error: "installed_package_corrupt"}
      }
      if (!restored.error) await this.port.select(name, restored.active)
      await this.port.enable(name, restored.enabled && !restored.error)
      if (pending.added) await this.port.remove(name, pending.added)
      this.port.write(this.put(state, restored, name))
    } else {
      await this.port.remove(name)
      this.port.write(this.put(state, null, name))
    }
    await this.port.refresh()
  }
  recover(): Promise<void> {
    return this.serial(async () => {
      const state = this.port.read()
      if (state.removing) {
        await this.port.enable(state.removing, false)
        await this.port.stop(state.removing)
        await this.port.remove(state.removing)
        this.port.write(this.put(state, null, state.removing))
      }
      await this.restore(this.port.read())
      for (const p of this.list()) {
        const v = p.versions.find((v) => v.version === p.active)
        if (!v) fail("invalid_registry")
        try {
          await this.port.verify(p.packageName, v)
        } catch {
          await this.port.enable(p.packageName, false)
          await this.port.stop(p.packageName)
          this.port.write(
            this.put(this.port.read(), {...p, enabled: false, error: "installed_package_corrupt"}, p.packageName),
          )
          continue
        }
        await this.port.select(p.packageName, p.active)
        await this.port.enable(p.packageName, p.enabled)
        if (!p.enabled) await this.port.stop(p.packageName)
      }
      await this.port.refresh()
    })
  }
  private async change(
    before: ManagedPackage | null,
    after: ManagedPackage,
    candidate?: PackageCandidate,
  ): Promise<void> {
    const state = this.port.read(),
      name = after.packageName
    if (state.pending || state.removing) fail("recovery_required")
    const wasRunning = this.port.running(name)
    const intent: PackageState = {...state, pending: {before, after, ...(candidate ? {added: candidate.version} : {})}}
    this.port.write(intent)
    try {
      await this.port.enable(name, false)
      await this.port.stop(name)
      if (candidate) await this.port.publish(candidate)
      const selected = after.versions.find((v) => v.version === after.active)
      if (!selected) fail("invalid_registry")
      await this.port.verify(name, selected)
      await this.port.select(name, after.active)
      await this.port.enable(name, after.enabled)
      await this.port.refresh()
      if (wasRunning && after.enabled) await this.port.start(name)
      this.port.write(this.put(state, after, name))
    } catch (error) {
      await this.restore(intent)
      if (wasRunning && this.list().find((p) => p.packageName === name)?.enabled) await this.port.start(name)
      throw error
    }
  }
  install(candidate: PackageCandidate): Promise<void> {
    return this.serial(async () => {
      const name = candidate.manifest.packageName
      const before = this.list().find((p) => p.packageName === name) ?? null
      if (!before && (await this.port.existing(name))) fail("unmanaged_package_conflict")
      const existing = before?.versions.find((v) => v.version === candidate.version)
      if (existing) {
        if (existing.digest !== candidate.digest) fail("version_conflict")
        if (existing.signer !== candidate.signer) fail("publisher_changed")
        fail("already_installed")
      }
      if (await this.port.existing(name, candidate.version)) fail("version_conflict")
      const publisher = before?.versions.find((v) => v.signer)?.signer
      if (publisher && publisher !== candidate.signer) fail("publisher_changed")
      if (before && semver.lte(candidate.version, before.active)) fail("older_version")
      const version: PackageVersion = {
        version: candidate.version,
        digest: candidate.digest,
        signer: candidate.signer,
        files: candidate.files,
      }
      await this.change(
        before,
        {
          packageName: name,
          name: candidate.manifest.name,
          active: candidate.version,
          enabled: before?.enabled ?? true,
          versions: [...(before?.versions ?? []), version],
        },
        candidate,
      )
    })
  }
  rollback(name: string, version: string): Promise<void> {
    return this.serial(async () => {
      const before = this.list().find((p) => p.packageName === name)
      if (!before || !before.versions.some((v) => v.version === version) || version === before.active)
        fail("version_missing")
      await this.change(before, {...before, active: version, error: undefined})
    })
  }
  setEnabled(name: string, enabled: boolean): Promise<void> {
    return this.serial(async () => {
      const before = this.list().find((p) => p.packageName === name)
      if (!before) fail("package_missing")
      await this.change(before, {...before, enabled, error: enabled ? undefined : before.error})
    })
  }
  uninstall(name: string): Promise<void> {
    return this.serial(async () => {
      const state = this.port.read()
      if (state.pending || state.removing) fail("recovery_required")
      const before = state.packages.find((p) => p.packageName === name)
      if (!before) fail("package_missing")
      // Persist disabled first so a crash during removal cannot restart a half-removed app.
      const disabled = {...before, enabled: false}
      this.port.write({...this.put(state, disabled, name), removing: name})
      await this.port.enable(name, false)
      await this.port.stop(name)
      await this.port.remove(name)
      this.port.write(this.put(state, null, name))
      await this.port.refresh()
    })
  }
}
