import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {MicStateCoordinator} from "./MicStateCoordinatorCore"
export {MicStateCoordinator} from "./MicStateCoordinatorCore"
const micStateCoordinator = new MicStateCoordinator(BluetoothSdk)
export default micStateCoordinator
