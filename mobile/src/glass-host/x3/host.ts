import {withX3CameraPermission} from "./miniapp-photo"
import {createMMKV} from "react-native-mmkv"
import type {Permission} from "../../../../aios/packages/glass-contract/src/index"
import {X3HostPort, type X3DeviceControl, type X3Pairing} from "../../../../aios/adapters/x3/host-port"
import {X3PairingFlow} from "../../../../aios/adapters/x3/pairing"
import {X3Error} from "../../../../aios/adapters/x3/wire"
import {BgTimer} from "../../../modules/engine/src/utils/timers"
import {phonePhotoCoordinator} from "../device-resources"
import {createPhoneX3Controller} from "./controller"
import {createPhoneX3Discovery} from "./discovery"

/** Composition only: construction starts no scan, media, model or device connection.
 * Caller provides the existing pairing UI's explicit glasses-confirmation action.
 */
export function createPhoneX3Host(
  permissions: () => Permission[],
  confirmGlasses: (name: string, signal: AbortSignal) => Promise<void>,
  report: (error: unknown) => void,
  subscribePermissions: (listener: () => void) => () => void,
) {
  const storage = createMMKV({id: "aios.glass.x3-pairing"})
  const pairing = new X3PairingFlow(() => createPhoneX3Discovery(() => {}), {
    setTimeout: (callback, ms) => BgTimer.setTimeout(callback, ms),
    clearTimeout: handle => BgTimer.clearTimeout(handle as number),
  })
  let candidates = new Set<string>(), firstPair: string | undefined
  const controller = createPhoneX3Controller(async signal => {
    candidates.clear()
    const found = await pairing.discover(signal)
    candidates = new Set(found.map(candidate => candidate.id))
    return found
  }, (candidate, signal) => firstPair === candidate.id ? () => confirmGlasses(`${candidate.name} (${candidate.id})`, signal) : undefined)
  const capture = (owner: string, request: string, signal?: AbortSignal) =>
    withX3CameraPermission({permissions, subscribe: subscribePermissions}, signal,
      abort => controller.capture(owner, request, abort))
  const photoProvider = {identity: () => controller.identity(), capture,
    look: (owner: string, request: string, signal?: AbortSignal) => controller.look(owner, request, signal)}
  const control: X3DeviceControl = {
    start: async () => {
      await controller.start()
      await phonePhotoCoordinator.setX3PhotoProvider(photoProvider)
    },
    stop: async () => {
      // Invalidate session before waiting for file readers; pending native work is cancelled now.
      const results = await Promise.allSettled([controller.stop(), pairing.stop(), phonePhotoCoordinator.setX3PhotoProvider()])
      candidates.clear(); firstPair = undefined
      const failed = results.find(result => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    },
    discover: signal => controller.discover(signal),
    connect: async (candidate, signal) => {
      try {
        if (candidates.has(candidate.id)) {
          firstPair = candidate.id
          await pairing.bond(candidate, signal)
        }
        return await controller.connect(candidate, signal)
      }
      finally {firstPair = undefined}
    },
    disconnect: async () => {
      const results = await Promise.allSettled([controller.disconnect(), phonePhotoCoordinator.releaseX3Photos()])
      const failed = results.find(result => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    },
    forget: candidate => controller.forget(candidate),
    request: (op, payload, signal) => controller.request(op, payload, signal),
    listenLost: listener => controller.listenLost(listener),
  }
  controller.listenLost(() => {void phonePhotoCoordinator.releaseX3Photos().catch(report)})
  const port = new X3HostPort(control, {
    permissions,
    storage: {
      load: () => {
        const raw = storage.getString("selected")
        if (!raw) return null
        const value: unknown = JSON.parse(raw)
        if (!value || typeof value !== "object") throw new X3Error("invalid_pairing_record")
        const record = value as Partial<X3Pairing>
        if (typeof record.id !== "string" || !record.id || typeof record.name !== "string" ||
          typeof record.nativeId !== "string" || !record.nativeId) throw new X3Error("invalid_pairing_record")
        return {id: record.id, name: record.name, nativeId: record.nativeId}
      },
      save: selected => {if (selected) storage.set("selected", JSON.stringify(selected)); else storage.remove("selected")},
    },
    capture,
  })
  return {port, controller}
}
