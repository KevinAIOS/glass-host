import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {getConfigValues} from "../runtime/bootstrap"

/** No extra queue: existing display flush/scheduler callers wait for device acceptance.
 * Host implementations own bounded transport waits; failures must reject, never fall back
 * to a different device. This promise does not certify physical rendering latency.
 */
export async function outputDeviceDisplay(event: Record<string, unknown>): Promise<void> {
  const output = getConfigValues().deviceDisplay
  if (!output) {await BluetoothSdk.displayEvent(event); return}
  const layout = event.layout
  if (layout && typeof layout === "object" && "layoutType" in layout && layout.layoutType === "clear_view") {
    await output.clear(typeof event.view === "string" ? event.view : "main")
  } else {
    await output.output(event)
  }
}

export async function clearDeviceDisplay(view = "main"): Promise<void> {
  const output = getConfigValues().deviceDisplay
  if (output) await output.clear(view)
  else await BluetoothSdk.clearDisplay()
}
