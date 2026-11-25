interface Store {
  get(app: string, key: string): Promise<unknown | null>
  set(app: string, key: string, value: string): Promise<void>
  delete(app: string, key: string): Promise<void>
  keys(app: string): Promise<string[]>
}
const prefix = "aios.setting."
/** Reuses the app/identity-scoped persistent store and its quotas. */
export class LocalAppSettings {
  constructor(private store: Store) {}
  async request(app: string, operation: string, payload: Record<string, unknown>): Promise<unknown> {
    if (operation === "aios_settings_list")
      return {keys: (await this.store.keys(app)).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))}
    if (typeof payload.key !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(payload.key))
      throw new Error("INVALID_SETTING_KEY")
    const key = prefix + payload.key
    if (operation === "aios_settings_get") {
      const raw = await this.store.get(app, key)
      if (raw !== null && typeof raw !== "string") throw new Error("INVALID_STORED_SETTING")
      return {value: raw === null ? null : JSON.parse(raw as string)}
    }
    if (operation === "aios_settings_delete") {
      await this.store.delete(app, key)
      return {}
    }
    if (operation !== "aios_settings_set") throw new Error("UNKNOWN_SETTING_OPERATION")
    const raw = JSON.stringify(payload.value)
    if (raw === undefined || raw.length > 65536) throw new Error("INVALID_SETTING_VALUE")
    await this.store.set(app, key, raw)
    return {}
  }
}
