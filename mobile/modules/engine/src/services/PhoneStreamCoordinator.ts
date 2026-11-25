// Preserve upstream defaults while independent Hosts inject device and service ports.
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {useGlassesStore} from "../stores/glasses"
import {isGlassesConnected} from "./GlassesReadiness"
import * as cloud from "./cloudStreamApi"
import {
  PhoneStreamCoordinator as Coordinator,
  type CoordinatorTimings,
  type GlassesLinkSource,
} from "./PhoneStreamCoordinatorCore"
export * from "./PhoneStreamCoordinatorCore"
export class PhoneStreamCoordinator extends Coordinator {
  constructor(timings: CoordinatorTimings = {}, deps: {linkSource?: GlassesLinkSource} = {}) {
    super(timings, {
      sdk: BluetoothSdk,
      cloud,
      linkSource: deps.linkSource ?? {
        isConnected: () => isGlassesConnected(useGlassesStore.getState().connection),
        subscribe: (listener) => useGlassesStore.subscribe((s) => isGlassesConnected(s.connection), listener),
      },
    })
  }
}
export const phoneStreamCoordinator = new PhoneStreamCoordinator()
