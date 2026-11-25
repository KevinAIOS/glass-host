// Upstream managed delivery is retained; independent hosts supply local delivery.
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {cloudClientService} from "./CloudClientService"
import {useGlassesStore} from "../stores/glasses"
import {PhonePhotoCoordinator as Coordinator} from "./PhonePhotoCoordinatorCore"
export * from "./PhonePhotoCoordinatorCore"
export class PhonePhotoCoordinator extends Coordinator {
  constructor() {
    super(BluetoothSdk, () => useGlassesStore.getState().connection, cloudClientService)
  }
}
export const phonePhotoCoordinator = new PhonePhotoCoordinator()
