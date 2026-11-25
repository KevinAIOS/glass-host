import {DeviceModels} from "../../modules/bluetooth-sdk/src/BluetoothSdk.types"
import type {Device} from "../../modules/bluetooth-sdk/src/BluetoothSdk.types"
import type {NativeDeviceStorage as DeviceStorage} from "../../../aios/adapters/mentra/host-port"

type KeyValueStore = {
  getString(key: string): string | undefined
  set(key: string, value: string): void
  remove(key: string): unknown
}
const KEY = "paired-device-v1"

/** Host-owned pairing persistence. Connection/readiness and input history are never restored. */
export function createDeviceStorage(store: KeyValueStore): DeviceStorage {
  return {
    load() {
      const raw = store.getString(KEY)
      if (!raw) return null
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== "object") throw new Error("Invalid paired device")
      const device = value as Record<string, unknown>
      if (
        typeof device.id !== "string" ||
        !device.id ||
        typeof device.name !== "string" ||
        !device.name ||
        !Object.values(DeviceModels).includes(device.model as Device["model"]) ||
        (device.address !== undefined && typeof device.address !== "string") ||
        (device.projectName !== undefined && typeof device.projectName !== "string")
      )
        throw new Error("Invalid paired device")
      return {
        id: device.id,
        name: device.name,
        model: device.model as Device["model"],
        ...(typeof device.address === "string" ? {address: device.address} : {}),
        ...(typeof device.projectName === "string" ? {projectName: device.projectName} : {}),
      }
    },
    save(device) {
      if (device) store.set(KEY, JSON.stringify(device))
      else store.remove(KEY)
    },
  }
}
