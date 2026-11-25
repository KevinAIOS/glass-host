import type {MediaAsset} from "../../../../aios/platform/media-store"
import type {PlatformSnapshot} from "../../../../aios/platform/facade"
import type {X3Snapshot} from "../../../../aios/adapters/x3/snapshot"

export interface X3MiniappPhotoContext {
  active: boolean
  selected: boolean
  platform: PlatformSnapshot
  permissions: PlatformSnapshot["permissions"]
  session: unknown
  snapshot: X3Snapshot | null
}
export function x3MiniappCameraAvailable(context: X3MiniappPhotoContext): boolean {
  return context.active && context.selected && !!context.session &&
    context.platform.device?.profile === "aios.device.rayneo-x3-pro" &&
    context.platform.connection.state === "connected" && context.platform.connection.ready === true &&
    context.snapshot?.capabilities.camera === true && ["device", "camera"].every(id =>
      context.permissions.some(p => p.id === `aios.permission.${id}` && p.scope === "host" && p.state === "granted"))
}

/** Reads only this app's persisted JPEG from the currently connected native device.
 * One owner-bound MediaStore lookup and one bounded local chunk read; no BLE or
 * new queue. Recheck after IO so stop, revocation and reconnect cannot disclose late bytes. */
export function createX3MiniappPhotoReader(ports: {
  context(): X3MiniappPhotoContext
  subscribePermissions(listener: () => void): () => void
  read(owner: string, id: string, offset: number, length: number, validate: (asset: MediaAsset) => void): Promise<unknown>
}) {
  return async (owner: string, id: string, offset: number, length: number) => {
    const initial = ports.context()
    let revoked = false
    const check = () => {
      const current = ports.context()
      if (revoked || !x3MiniappCameraAvailable(current) || current.session !== initial.session ||
          current.snapshot?.device.id !== initial.snapshot?.device.id || current.platform.device?.id !== initial.platform.device?.id)
        throw new Error("PHOTO_NOT_AVAILABLE")
    }
    check()
    if (!owner || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 49152)
      throw new Error("INVALID_RANGE")
    const off = ports.subscribePermissions(() => {if (!x3MiniappCameraAvailable(ports.context())) revoked = true})
    try {
      check()
      const result = await ports.read(owner, id, offset, length, asset => {
        check()
        if (asset.id !== id || asset.owner !== owner || asset.source !== "native_photo" || asset.mime_type !== "image/jpeg" ||
            asset.device_id !== initial.snapshot?.device.id || offset > asset.bytes) throw new Error("ASSET_NOT_FOUND")
      })
      check()
      return result
    } finally {off()}
  }
}

/** One listener per in-flight explicit capture; unrelated permission changes do not
 * cancel it. The existing capture signal owns cancellation and partial-file cleanup. */
export async function withX3CameraPermission<T>(ports: {
  permissions(): PlatformSnapshot["permissions"]
  subscribe(listener: () => void): () => void
}, signal: AbortSignal | undefined, capture: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const allowed = () => ["device", "camera"].every(id => ports.permissions().some(p =>
    p.id === `aios.permission.${id}` && p.scope === "host" && p.state === "granted"))
  const denied = () => Object.assign(new Error("PERMISSION_DENIED"), {code: "PERMISSION_DENIED"})
  if (!allowed()) throw denied()
  const abort = new AbortController(), cancel = () => abort.abort()
  let revoked = false
  const off = ports.subscribe(() => {if (!allowed()) {revoked = true; cancel()}})
  signal?.addEventListener("abort", cancel, {once: true})
  try {
    if (signal?.aborted) cancel()
    if (!allowed()) {revoked = true; cancel()}
    if (revoked) throw denied()
    const result = await capture(abort.signal)
    if (revoked || !allowed()) throw denied()
    if (abort.signal.aborted) throw Object.assign(new Error("OPERATION_CANCELLED"), {code: "OPERATION_CANCELLED"})
    return result
  } catch (error) {if (revoked) throw denied(); throw error}
  finally {off(); signal?.removeEventListener("abort", cancel)}
}
