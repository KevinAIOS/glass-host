import {PermissionsAndroid, Platform} from "react-native"

/** An app grant cannot replace Android's microphone consent for the Host process. */
export async function ensureApplicationSystemPermission(permission: string): Promise<void> {
  if (permission !== "MICROPHONE" || Platform.OS !== "android") return
  const id = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
  if (await PermissionsAndroid.check(id)) return
  if ((await PermissionsAndroid.request(id)) !== PermissionsAndroid.RESULTS.GRANTED) {
    throw new Error("MICROPHONE_SYSTEM_PERMISSION_DENIED")
  }
}
