import {isMetaTransientFrameId, type MetaTransientFramePorts} from "./meta-transient-frames"

export interface MetaFrameFilesystem {
  makeDirectoryAsync(uri: string, options: {intermediates: boolean}): Promise<void>
  getInfoAsync(uri: string): Promise<{exists: boolean; isDirectory?: boolean; size?: number}>
  moveAsync(options: {from: string; to: string}): Promise<void>
  deleteAsync(uri: string, options: {idempotent: boolean}): Promise<void>
}

const failure = (code: string) => Object.assign(new Error(code), {code})
const checkedId = (id: string) => {
  if (!isMetaTransientFrameId(id)) throw failure("INVALID_REQUEST")
  return id
}

/** Internal ports only: the bounded MetaTransientFrames entries own provenance.
 * No durable index, placeholder file, or additional registration survives reserve.
 * Expo legacy has no atomic no-clobber move; checks are private-process guards.
 */
export function createMetaTransientFrameFiles(
  documentDirectory: string | null,
  fs: MetaFrameFilesystem,
): Pick<MetaTransientFramePorts, "stageUri" | "assetUri" | "reserve" | "retain" | "remove"> {
  if (!documentDirectory) throw failure("STORAGE_ERROR")
  const directory = documentDirectory.endsWith("/") ? documentDirectory : `${documentDirectory}/`
  const staging = `${directory}aios-meta-capture/`
  const assets = `${directory}aios-media/assets/`
  // Filled only after our successful move, never by reserve. A collision or
  // pre-Native cancellation cannot leak a registration or adopt an old asset.
  const ownedAssets = new Set<string>()
  const stageUri = (id: string) => `${staging}${checkedId(id)}.jpg`
  const assetUri = (id: string) => `${assets}${checkedId(id)}.jpg`

  return {
    stageUri,
    assetUri,
    async reserve(id) {
      const from = stageUri(id)
      const to = assetUri(id)
      await fs.makeDirectoryAsync(staging, {intermediates: true})
      await fs.makeDirectoryAsync(assets, {intermediates: true})
      const [source, target] = await Promise.all([fs.getInfoAsync(from), fs.getInfoAsync(to)])
      if (source.exists || target.exists) throw failure("DUPLICATE_REQUEST")
    },
    async retain(id, uri, bytes) {
      const from = stageUri(id)
      const to = assetUri(id)
      const normalized = uri.replace(/^file:\/(?!\/)/, "file:///")
      if (normalized !== from) throw failure("UNOWNED_CAPTURE")
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 5_000_000) throw failure("INVALID_CAPTURE_BYTES")
      const source = await fs.getInfoAsync(from)
      if (!source.exists || source.isDirectory || source.size !== bytes) throw failure("INVALID_CAPTURE_BYTES")
      // Never replace or adopt an existing asset. Cleanup below protects it
      // because only our successful moves enter ownedAssets.
      if ((await fs.getInfoAsync(to)).exists) throw failure("DUPLICATE_REQUEST")
      await fs.moveAsync({from, to})
      ownedAssets.add(id)
      const [left, retained] = await Promise.all([fs.getInfoAsync(from), fs.getInfoAsync(to)])
      if (left.exists || !retained.exists || retained.isDirectory || retained.size !== bytes)
        throw failure("INVALID_CAPTURE_BYTES")
      return to
    },
    async remove(id) {
      // Called only for this helper's registered entries; never enumerate a
      // directory, remove mp4 files, or accept a caller-supplied path.
      const from = stageUri(id)
      const to = assetUri(id)
      await fs.deleteAsync(from, {idempotent: true})
      if (ownedAssets.has(id)) {
        await fs.deleteAsync(to, {idempotent: true})
        ownedAssets.delete(id)
      }
    },
  }
}
