import {File} from "expo-file-system"
import appRegistry from "../../modules/engine/src/services/AppRegistry"
import {storage, StorageValueNotFoundError} from "../../modules/engine/src/utils/storage/storage"
import {declaredPermissions, type PermissionManifest} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {AppPermissions} from "./app-permissions"
import {AppPermissionAsker} from "./app-permission-prompt"
import {currentMiniappAccount} from "./local-service-bridge"

const key = () => `aios.app-permissions.v2:${JSON.stringify(currentMiniappAccount())}`
export const appPermissions = new AppPermissions({
  read: () => {
    const value = storage.load<unknown>(key())
    if (value.is_ok()) return value.value
    if (value.error instanceof StorageValueNotFoundError) return undefined
    throw value.error
  },
  write: (value) => {
    const saved = storage.save(key(), value)
    if (saved.is_error()) throw saved.error
  },
})
/** App 内权限: the centered dialog behind every runtime permission question. */
export const appPermissionAsker = new AppPermissionAsker(appPermissions)
export const appPermissionPolicy = {
  granted: (name: string, manifest?: PermissionManifest): string[] => {
    if (appPermissions.isChanging(name)) return []
    const granted = appPermissions.granted(name, manifest)
    // A declared permission nobody decided on yet is asked, not refused quietly.
    if (manifest?.version && declaredPermissions(manifest).some((p) => !granted.includes(p)))
      appPermissionAsker.noticeUndecided(name, manifest)
    return granted
  },
}

export async function currentPermissionManifest(name: string): Promise<PermissionManifest> {
  const version = await appRegistry.getActiveVersion(name)
  const manifest: unknown = JSON.parse(new File(appRegistry.getBundleDir(name, version), "miniapp.json").textSync())
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("version" in manifest) ||
    manifest.version !== version ||
    ("permissions" in manifest && !Array.isArray(manifest.permissions))
  )
    throw new Error("invalid_manifest")
  return manifest as PermissionManifest
}
