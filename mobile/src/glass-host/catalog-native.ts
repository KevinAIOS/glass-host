import {File, Paths} from "expo-file-system"
import {
  CatalogClient,
  type AccountSession,
  type CatalogEntry,
} from "../../../aios/packages/glass-contract/src/catalog-client"
import {storage} from "../../modules/engine/src/utils/storage/storage"
import {prepareCatalogPackage, discardPackage, packageManager} from "./package-native"
import {appDataSessions} from "./data-sessions"
const key = "aios.catalog.address.v1"
const saved = storage.load<string>(key)
let address = saved.is_ok() ? saved.value : process.env.EXPO_PUBLIC_AIOS_CATALOG_URL ?? ""
let session: AccountSession | undefined
let generation = 0
export const catalogAccount = {
  address: () => address,
  session: () => session,
  generation: () => generation,
  configure(next: string) {
    const checked = new CatalogClient(next).address
    if (checked === address) return
    this.clear()
    address = checked
    const result = storage.save(key, checked)
    if (result.is_error()) throw result.error
  },
  set(next: AccountSession) {
    this.clear()
    session = next
  },
  clear() {
    generation++
    session = undefined
    appDataSessions.configure()
  },
  client: () => new CatalogClient(address),
}
export async function installCatalogEntry(entry: CatalogEntry) {
  const client = catalogAccount.client(),
    stamp = generation
  const bytes = await client.download(entry.release)
  if (generation !== stamp) throw new Error("session_changed")
  const file = new File(Paths.cache, `catalog-${entry.release.digest}.zip`)
  let candidate
  try {
    file.write(bytes)
    candidate = await prepareCatalogPackage(file, entry.release)
    if (generation !== stamp) throw new Error("session_changed")
    await packageManager.install(candidate)
  } finally {
    if (candidate) discardPackage(candidate)
    if (file.exists) file.delete()
  }
}
