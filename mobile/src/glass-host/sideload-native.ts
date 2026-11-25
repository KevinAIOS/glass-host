import {Directory, File, Paths} from "expo-file-system"
import * as RNFS from "@dr.pogodin/react-native-fs"
import {discardPackage, preparePackage} from "./package-native"
import {MAX_ZIP_BYTES} from "./package-format"
import {assertSideloadToken, type SideloadReceipt} from "./sideload"

function inbox() {
  const folder = new Directory(Paths.document, "aios-inbox")
  folder.create({intermediates: true, idempotent: true})
  return folder
}
export function writeSideloadReceipt(value: SideloadReceipt) {
  assertSideloadToken(value.token)
  const dest = new File(inbox(), `${value.token}.json`)
  const temp = new File(inbox(), `${value.token}.tmp`)
  temp.write(JSON.stringify(value))
  // The inbox is private; readers retry a missing receipt during this short replace.
  if (dest.exists) dest.delete()
  temp.move(dest)
}
export async function prepareSideload(token: string) {
  assertSideloadToken(token)
  const zip = new File(inbox(), `${token}.zip`)
  try {
    if (!zip.exists || zip.size > MAX_ZIP_BYTES) throw new Error("invalid_archive")
    if ((await RNFS.hash(zip.uri.replace(/^file:\/\//, ""), "sha256")).toLowerCase() !== token)
      throw new Error("digest_mismatch")
    const candidate = await preparePackage(zip)
    if (candidate.digest !== token) {
      discardPackage(candidate)
      throw new Error("digest_mismatch")
    }
    try {
      writeSideloadReceipt({schema: 1, token, state: "staged", packageName: candidate.manifest.packageName})
    } catch (error) {
      discardPackage(candidate)
      throw error
    }
    return candidate
  } catch (error) {
    writeSideloadReceipt({
      schema: 1,
      token,
      state: "error",
      error: error instanceof Error ? error.message : "sideload_failed",
    })
    throw error
  } finally {
    try {
      if (zip.exists) zip.delete()
    } catch (error) {
      console.warn("AIOS inbox cleanup failed", error)
    }
  }
}
