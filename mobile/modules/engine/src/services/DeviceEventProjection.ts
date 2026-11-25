import type {BluetoothSdkEventMap} from "@mentra/bluetooth-sdk"
import type {GlassesState} from "../stores/glasses"

export type StateEventName = "battery_status" | "wifi_status_change" | "hotspot_status_change"
export type StateEvent = {[K in StateEventName]: {name: K; data: BluetoothSdkEventMap[K]}}[StateEventName]

/** Shared inbound state rules for the full runtime router and device-only Engine. */
export function projectDeviceStateEvent(state: GlassesState, event: StateEvent): void {
  switch (event.name) {
    case "battery_status":
      state.setBatteryInfo(event.data.level, event.data.charging, state.caseBatteryLevel, state.caseCharging)
      break
    case "wifi_status_change": {
      const {type: _type, ...wifi} = event.data
      state.setGlassesInfo({wifi})
      break
    }
    case "hotspot_status_change": {
      const eventData = event.data
      const enabled = eventData.state === "enabled"
      state.setHotspotInfo(
        enabled,
        enabled ? eventData.ssid : "",
        enabled ? eventData.password : "",
        enabled ? eventData.localIp : "",
      )
      break
    }
  }
}
