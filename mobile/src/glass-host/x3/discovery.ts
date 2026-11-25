import BleManager from "react-native-ble-manager"
import {X3Discovery, type X3Candidate, type X3DiscoveryOptions} from "../../../../aios/adapters/x3/discovery"
import {BgTimer} from "../../../modules/engine/src/utils/timers/timers"

/** Constructing does nothing; an explicit UI action must call start(), then bondSelected(id). */
export function createPhoneX3Discovery(changed: (candidates: readonly X3Candidate[]) => void, options: Omit<X3DiscoveryOptions, "schedule"> = {}) {
  return new X3Discovery(BleManager, changed, {...options, schedule: (callback, ms) => {
    const timer = BgTimer.setTimeout(callback, ms)
    return () => BgTimer.clearTimeout(timer)
  }})
}
