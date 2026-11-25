/**
 * 第三方 App: the packages the user installed themselves (sideload, dev
 * install) live only on the phone, in the miniapp registry. The Apps tab lists
 * them next to the catalog's bundled Apps and can uninstall them.
 *
 * The pure parts (merge, classification) are here; the native registry is
 * reached lazily so this module, and the screens that import it, stay
 * importable without the miniapp engine.
 */
import type {SeedApp} from "./seed"

export type LocalApp = {packageName: string; name: string; description?: string; version?: string}
export const LOCAL_SOURCE = "local"

/** Bundled Apps come from the catalog; a local package that is not in it is a third-party App. */
export function mergeLocalApps(catalog: SeedApp[], local: LocalApp[]): SeedApp[] {
  const known = new Set(catalog.map((a) => a.packageName).filter(Boolean))
  const extra = local
    .filter((app) => app.packageName && !known.has(app.packageName))
    .map<SeedApp>((app) => ({
      id: app.packageName,
      name: app.name || app.packageName,
      summary: app.description?.trim() ? app.description.trim().slice(0, 60) : "自己装的 App",
      description: app.description,
      category: "生活",
      installed: true,
      packageName: app.packageName,
      source: LOCAL_SOURCE,
      dependencies: [],
    }))
  return [...catalog, ...extra]
}
/** Only what the user installed themselves can be uninstalled; the rest ships inside AIOS. */
export const canUninstall = (app: Pick<SeedApp, "source">) => app.source === LOCAL_SOURCE

type Registry = {
  list(): LocalApp[]
  uninstall(packageName: string): Promise<void>
}
let registry: Registry | undefined
/** Tests and previews: replace the native registry. */
export function useLocalAppRegistry(next: Registry | undefined) {
  registry = next
}
function nativeRegistry(): Registry {
  // The engine's app store initializes native modules on import; only load it on the phone.
  const {useAppStatusStore} = require("../../../modules/engine/src/stores/apps") as typeof import("../../../modules/engine/src/stores/apps")
  return {
    list: () =>
      useAppStatusStore
        .getState()
        .apps.filter((app) => app.local && !app.hidden && !!app.packageName)
        .map((app) => ({
          packageName: app.packageName,
          name: app.name,
          description: (app as {description?: string}).description,
          version: app.version,
        })),
    uninstall: async (packageName) => {
      const {uninstallLocalApp} = require("../miniapps") as typeof import("../miniapps")
      await uninstallLocalApp(packageName)
    },
  }
}
export function listLocalApps(): LocalApp[] {
  try {
    return (registry ?? nativeRegistry()).list()
  } catch {
    return []
  }
}
export function uninstallLocal(packageName: string): Promise<void> {
  return (registry ?? nativeRegistry()).uninstall(packageName)
}
