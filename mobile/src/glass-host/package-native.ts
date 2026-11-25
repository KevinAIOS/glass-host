import {appDataSessions} from "./data-sessions"
import Crust from "@mentra/crust"
import {appPermissions} from "./app-permissions-native"
import {
  verifyPackageSource,
  type PackageSource,
  type PackageRelease,
} from "../../../aios/packages/glass-contract/src/packages"
import {parsePackageState} from "./package-state"
import {Directory, File, Paths} from "expo-file-system"
import * as RNFS from "@dr.pogodin/react-native-fs"
import {unzip} from "react-native-zip-archive"
import appRegistry from "../../modules/engine/src/services/AppRegistry"
import localMiniappRuntime from "../../modules/engine/src/services/LocalMiniappRuntime"
import {miniappLauncher} from "../../modules/engine/src/services/MiniappLauncher"
import {useAppStatusStore} from "../../modules/engine/src/stores/apps"
import {storage, StorageValueNotFoundError} from "../../modules/engine/src/utils/storage/storage"
import {assertMiniappSegment} from "../../modules/engine/src/services/miniappPaths"
import {PackageManager, type PackageCandidate, type PackageState, type PackageVersion} from "./package-manager"
import {
  fail,
  inspectPackageZip,
  MAX_ZIP_BYTES,
  packageManifest,
  PACKAGE_RECEIPT,
  verifyPackageProof,
} from "./package-format"

const STATE_KEY = "aios.packages.v1"
const nativePath = (uri: string) => uri.replace(/^file:\/\//, "")
let sequence = 0
async function hashes(dir: Directory): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const walk = async (folder: Directory, prefix: string) => {
    for (const file of folder.list()) {
      const name = prefix + file.name
      if (file instanceof Directory) await walk(file, name + "/")
      else result[name] = (await RNFS.hash(nativePath(file.uri), "sha256")).toLowerCase()
    }
  }
  await walk(dir, "")
  return result
}
async function verifyDirectory(dir: Directory, version: PackageVersion): Promise<void> {
  if (!dir.exists) fail("installed_package_corrupt")
  const current = await hashes(dir)
  if (
    Object.keys(current).length !== Object.keys(version.files).length ||
    Object.entries(version.files).some(([name, hash]) => current[name] !== hash)
  )
    fail("digest_mismatch")
}
function readState(): PackageState {
  const stored = storage.load<PackageState>(STATE_KEY)
  if (stored.is_error()) {
    if (stored.error instanceof StorageValueNotFoundError) return {schema: 1, packages: []}
    fail("invalid_registry")
  }
  return parsePackageState(stored.value)
}
export const packageManager = new PackageManager({
  read: readState,
  write: (state) => {
    const saved = storage.save(STATE_KEY, state)
    if (saved.is_error()) throw saved.error
  },
  existing: async (name, version) =>
    version
      ? appRegistry.getInstalledVersions(name).includes(version)
      : appRegistry.getInstalledVersions(name).length > 0,
  publish: async (candidate) => {
    await verifyDirectory(new Directory(candidate.stage), candidate)
    appRegistry.publishVerifiedBundle(candidate.stage, candidate.manifest.packageName, candidate.version)
  },
  verify: async (name, version) => {
    assertMiniappSegment(name, "package")
    assertMiniappSegment(version.version, "version")
    await verifyDirectory(new Directory(appRegistry.getBundleDir(name, version.version)), version)
  },
  select: async (name, version) => appRegistry.activateInstalledVersion(name, version),
  enable: async (name, enabled) => appRegistry.setEnabled(name, enabled),
  remove: async (name, version) =>
    appPermissions.change(name, async () => {
      appDataSessions.revoke(name)
      assertMiniappSegment(name, "package")
      if (version) assertMiniappSegment(version, "version")
      if (!version) appPermissions.forget(name)
      if (!version) await Crust.mentraJsClearStorage(name)
      const result = await appRegistry.uninstall(name, version)
      if (result.is_error()) throw result.error
      if (!version) {
        for (const key of [`${name}_active_version`, `aios_package_enabled:${name}`]) {
          const removed = storage.remove(key)
          if (removed.is_error()) throw removed.error
        }
      }
    }),
  running: (name) => useAppStatusStore.getState().apps.some((a) => a.packageName === name && a.running),
  stop: async (name) => {
    appDataSessions.revoke(name)
    await miniappLauncher.stop(name)
    if (useAppStatusStore.getState().apps.some((a) => a.packageName === name))
      await useAppStatusStore.getState().stop(name)
  },
  start: async (name) => {
    const store = useAppStatusStore.getState()
    const app = store.apps.find((a) => a.packageName === name)
    if (!app || !(await store.start(app))) fail("start_failed")
    await localMiniappRuntime.waitForConnect(name, 10_000)
  },
  refresh: async () => {
    await useAppStatusStore.getState().refresh()
  },
})

export async function verifyManagedLaunch(name: string): Promise<void> {
  if (appPermissions.isChanging(name)) fail("permission_change_in_progress")
  const state = readState()
  const record =
    state.pending?.after.packageName === name ? state.pending.after : state.packages.find((p) => p.packageName === name)
  if (!record) return
  if (!record.enabled) fail("package_disabled")
  const version = record.versions.find((v) => v.version === record.active)
  if (!version || (await appRegistry.getActiveVersion(name)) !== record.active) fail("invalid_registry")
  await verifyDirectory(new Directory(appRegistry.getBundleDir(name, version.version)), version)
}

/** Every imported archive is copied to private staging; the picked file is never modified. */
export async function preparePackage(file: File, source: PackageSource = {kind: "local"}): Promise<PackageCandidate> {
  if (file.size > MAX_ZIP_BYTES) fail("archive_too_large")
  const temp = new Directory(Paths.cache, `aios_package_${Date.now()}_${++sequence}`)
  temp.create()
  try {
    const zip = new File(temp, "package.zip")
    // Android document pickers return content:// URIs; Expo File.copy requires a java.io.File.
    // The inherited native filesystem bridge copies through ContentResolver instead.
    await RNFS.copyFile(nativePath(file.uri), nativePath(zip.uri))
    if (zip.size > MAX_ZIP_BYTES) fail("archive_too_large")
    const entries = inspectPackageZip(await zip.bytes())
    const stage = new Directory(temp, "payload")
    stage.create()
    await unzip(zip.uri, stage.uri)
    const files = await hashes(stage)
    if (Object.keys(files).length !== entries.size) fail("invalid_archive")
    for (const [name, size] of entries) if (!files[name] || new File(stage, name).size !== size) fail("invalid_archive")
    if (new File(stage, "miniapp.json").size > 256 * 1024) fail("invalid_manifest")
    const manifest = packageManifest(JSON.parse(new File(stage, "miniapp.json").textSync()))
    for (const entry of [manifest.entry.background, manifest.entry.ui]) {
      if (entry && !files[entry.replace(/^\.\//, "")]) fail("entry_missing")
    }
    const proofFile = new File(stage, PACKAGE_RECEIPT)
    if (proofFile.exists && proofFile.size > 512 * 1024) fail("invalid_signature")
    const payload = {...files}
    delete payload[PACKAGE_RECEIPT]
    const signer = verifyPackageProof(proofFile.exists ? JSON.parse(proofFile.textSync()) : null, manifest, payload)
    const candidate = {
      stage: stage.uri,
      manifest,
      version: manifest.version,
      signer,
      files,
      digest: (await RNFS.hash(nativePath(zip.uri), "sha256")).toLowerCase(),
    }
    verifyPackageSource(source, {...candidate, packageName: manifest.packageName})
    return candidate
  } catch (error) {
    if (temp.exists) temp.delete()
    throw error
  }
}
/** Catalog and local import use the same staging, signature, file checks and PackageManager.install path. */
export function prepareCatalogPackage(file: File, release: PackageRelease): Promise<PackageCandidate> {
  return preparePackage(file, {kind: "catalog", release})
}
export async function pickPackage(): Promise<PackageCandidate | null> {
  try {
    const selected = await File.pickFileAsync(undefined, "application/zip")
    return preparePackage(Array.isArray(selected) ? selected[0] : selected)
  } catch (error) {
    if (error instanceof Error && /cancel/i.test(error.message)) return null
    throw error
  }
}
export function discardPackage(candidate: PackageCandidate): void {
  const parent = new Directory(candidate.stage).parentDirectory
  if (parent.name.startsWith("aios_package_") && parent.exists) parent.delete()
}
