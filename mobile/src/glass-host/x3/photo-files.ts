import * as fs from "expo-file-system/legacy"
import {mediaId} from "../media-native"

/** MediaStore already owns this staging directory and accepts only its assigned ID.
 * Ordinary look uses cache instead; neither path is an automatic gallery save.
 */
export const x3PhotoFiles = {
  createUri(_owner: string, _request: string, captureId?: string) {
    const id = captureId ?? mediaId()
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(id)) throw new Error("INVALID_ASSET_ID")
    const base = captureId ? fs.documentDirectory : fs.cacheDirectory
    if (!base) throw new Error("STORAGE_UNAVAILABLE")
    return `${base}${captureId ? "aios-meta-capture" : "aios-x3-look"}/${id}.jpg`
  },
  async write(uri: string, base64: string) {
    await fs.makeDirectoryAsync(uri.slice(0, uri.lastIndexOf("/") + 1), {intermediates: true})
    await fs.writeAsStringAsync(uri, base64, {encoding: fs.EncodingType.Base64})
  },
  remove: (uri: string) => fs.deleteAsync(uri, {idempotent: true}),
}
