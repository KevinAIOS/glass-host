import BleManager from "react-native-ble-manager"
import {createX3BleLink, type X3BleOptions} from "../../../../aios/adapters/x3/ble-link"
import {createX3Connection} from "../../../../aios/adapters/x3/connection"
import {X3Error} from "../../../../aios/adapters/x3/wire"
import {BgTimer} from "../../../modules/engine/src/utils/timers/timers"

/** Android phone binding. Caller supplies the device selected in an explicit pairing flow.
 * No scan/bond or Meta model mutation. The glasses must separately confirm the bonded phone.
 * Legacy PermissionsUtils/gallerySyncService direct start calls are not coordinated by this
 * wrapper: avoid simultaneous initialization until their existing call sites are integrated.
 */
export function createPhoneX3BleLink(peripheralId: string, options: Omit<X3BleOptions, "schedule"> = {}) {
  return createX3BleLink(BleManager, peripheralId, {
    connectionPriority: 1,
    ...options,
    schedule: (callback, ms) => {
      const timer = BgTimer.setTimeout(callback, ms)
      return () => BgTimer.clearTimeout(timer)
    },
  })
}

/** The owning route supplies a fresh random session ID and retains close() for teardown.
 * Both ATT waits and application-response deadlines use Android background timers.
 */
export function createPhoneX3Connection(peripheralId: string, sessionId: string, signal?: AbortSignal,
  options: Omit<X3BleOptions, "schedule"> = {}) {
  const connection = createX3Connection(createPhoneX3BleLink(peripheralId, options), sessionId, {
    signal,
    timers: {
      setTimeout: (callback, ms) => BgTimer.setTimeout(callback, ms),
      clearTimeout: handle => BgTimer.clearTimeout(handle as number),
    },
  })
  // One bounded setup failure record; no address, payload or native error text.
  // Observe without replacing ready, so cleanup/cancellation semantics stay intact.
  void connection.ready.catch(error => {
    console.warn("AIOS_X3_SETUP_FAILED", {sessionId,
      code: error instanceof X3Error ? error.code : "unexpected_setup_error"})
  })
  return connection
}
