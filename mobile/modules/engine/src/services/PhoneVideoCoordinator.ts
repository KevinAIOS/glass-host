// Preserve the upstream singleton API; local hosts inject their own SDK and state.
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {useGlassesStore} from "../stores/glasses"
import {PhoneVideoCoordinator as Coordinator} from "./PhoneVideoCoordinatorCore"
export * from "./PhoneVideoCoordinatorCore"
export class PhoneVideoCoordinator extends Coordinator {
  constructor() {
    super(BluetoothSdk, () => useGlassesStore.getState().connection)
  }
}
export const phoneVideoCoordinator = new PhoneVideoCoordinator()
