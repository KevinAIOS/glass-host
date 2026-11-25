import {X3DeviceController} from "../../../../aios/adapters/x3/device-controller"
import type {X3Candidate} from "../../../../aios/adapters/x3/host-port"
import {mediaId, mediaStore} from "../media-native"
import {createPhoneX3Connection} from "./ble-manager"
import {x3PhotoFiles} from "./photo-files"

/** UI owns explicit discovery and the first-pair glasses-confirmation gate.
 * Omit that gate for an already authorized remembered peer; the server always enforces binding.
 */
export function createPhoneX3Controller(
  discover: (signal: AbortSignal) => Promise<X3Candidate[]>,
  pairingGate: (candidate: X3Candidate, signal: AbortSignal) => (() => Promise<void>) | undefined,
) {
  return new X3DeviceController({
    discover,
    connect: (candidate, signal) => createPhoneX3Connection(candidate.id, mediaId(), signal, {
      // One bounded setup negotiation; use the actual negotiated payload in both peers.
      // MTU 23 fragments a single JPEG into thousands of notifications.
      // The link/Bridge also cap attribute values at 512 bytes for MTU 517.
      mtu: 517,
      beforeSubscribe: pairingGate(candidate, signal),
    }),
    files: x3PhotoFiles,
    store: mediaStore,
    now: () => performance.now(),
  })
}
