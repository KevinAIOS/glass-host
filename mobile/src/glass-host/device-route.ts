import {createMMKV} from "react-native-mmkv"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {DeviceRoute} from "../../../aios/platform/device-routing-port"

const routing = createMMKV({id: "aios.glass.device-route"})
const listeners = new Set<() => void>()
export function getDeviceRoute(): DeviceRoute {
  const saved = routing.getString("route")
  if (saved === undefined || saved === "mentra") return "mentra"
  if (saved === "meta" || saved === "x3") return saved
  throw new Error("INVALID_DEVICE_ROUTE")
}
export const isX3Selected = () => getDeviceRoute() === "x3"
export const isMentraSelected = () => getDeviceRoute() === "mentra"
export const isMetaSelected = () => getDeviceRoute() === "meta"
export const subscribeDeviceRoute = (listener: () => void) => {
  listeners.add(listener)
  return () => {listeners.delete(listener)}
}
export const deviceRoutingStorage = {
  load: getDeviceRoute,
  save: (route: DeviceRoute) => {
    BluetoothSdk.setSelectedBluetoothAudio(route === "meta", null)
    routing.set("route", route)
    for (const listener of listeners) {try {listener()} catch { /* Other owners must still be notified. */ }}
  },
}
