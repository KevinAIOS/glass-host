import {
  APP_PERMISSIONS,
  declaredPermissions,
  type AppPermission,
  type PermissionManifest,
} from "../../modules/engine/src/services/MiniappPermissionPolicy"

interface GrantRecord {
  packageName: string
  version: string
  declared: string[]
  granted: string[]
}
interface GrantState {
  schema: 1
  apps: GrantRecord[]
}

/** Host-owned consent, never writable through the Miniapp storage bridge. */
export class AppPermissions {
  private readonly changes = new Set<string>()

  isChanging(packageName: string): boolean {
    return this.changes.has(packageName)
  }

  /** Consent and uninstall share a lock, so an in-flight grant cannot survive removal. */
  async change<T>(packageName: string, work: () => Promise<T>): Promise<T> {
    if (this.changes.has(packageName)) throw new Error("permission_change_in_progress")
    this.changes.add(packageName)
    try {
      return await work()
    } finally {
      this.changes.delete(packageName)
    }
  }

  constructor(private readonly io: {read(): unknown; write(state: GrantState): void}) {}

  private state(): GrantState {
    const value = this.io.read()
    if (value === undefined) return {schema: 1, apps: []}
    if (
      !value ||
      typeof value !== "object" ||
      !("schema" in value) ||
      value.schema !== 1 ||
      !("apps" in value) ||
      !Array.isArray(value.apps)
    )
      throw new Error("invalid_permission_store")
    for (const app of value.apps as unknown[]) {
      if (
        !app ||
        typeof app !== "object" ||
        !("packageName" in app) ||
        typeof app.packageName !== "string" ||
        !("version" in app) ||
        typeof app.version !== "string" ||
        !("declared" in app) ||
        !Array.isArray(app.declared) ||
        !app.declared.every((p: unknown) => typeof p === "string") ||
        !("granted" in app) ||
        !Array.isArray(app.granted) ||
        !app.granted.every((p: unknown) => typeof p === "string" && APP_PERMISSIONS.includes(p as AppPermission))
      )
        throw new Error("invalid_permission_store")
    }
    return value as GrantState
  }

  granted(packageName: string, manifest?: PermissionManifest): string[] {
    try {
      const declared = declaredPermissions(manifest).sort()
      const record = this.state().apps.find((app) => app.packageName === packageName)
      if (
        !manifest?.version ||
        !record ||
        record.version !== manifest.version ||
        JSON.stringify(record.declared) !== JSON.stringify(declared)
      )
        return []
      return record.granted.filter((p) => declared.includes(p))
    } catch {
      return []
    } // Corrupt storage cannot become permission to use a sensor.
  }

  /** The grants on record for this package (隐私 page); the version check happens at use, not here. */
  recorded(packageName: string): string[] {
    try {
      return [...(this.state().apps.find((app) => app.packageName === packageName)?.granted ?? [])]
    } catch {
      return []
    }
  }

  set(packageName: string, manifest: PermissionManifest, permission: AppPermission, allowed: boolean): void {
    const declared = declaredPermissions(manifest).sort()
    if (!manifest.version || !APP_PERMISSIONS.includes(permission) || !declared.includes(permission))
      throw new Error("permission_not_declared")
    const state = this.state()
    const grants = new Set(this.granted(packageName, manifest))
    if (allowed) grants.add(permission)
    else grants.delete(permission)
    this.io.write({
      schema: 1,
      apps: [
        ...state.apps.filter((app) => app.packageName !== packageName),
        {packageName, version: manifest.version, declared, granted: [...grants].sort()},
      ],
    })
  }

  forget(packageName: string): void {
    const state = this.state()
    this.io.write({schema: 1, apps: state.apps.filter((app) => app.packageName !== packageName)})
  }
}
