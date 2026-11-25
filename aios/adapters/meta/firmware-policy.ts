import type {MetaState} from "./host-port"

export const META_SDK_VERSION = "1.0.0"
export type FirmwareAssessment = {
  status: "supported" | "warning" | "rejected"
  reason: "sdk_compatible" | "firmware_unknown" | "device_update_required" | "sdk_update_required" | "compatibility_unknown" | "sdk_unvalidated"
  canCapture: boolean
  // DAT compatibility is a vendor report, never a claim of AIOS hardware regression.
  evidence: "sdk_reported"
}

export function assessMetaFirmware(sdk: string, firmware: string, compatibility: string): FirmwareAssessment {
  const reason: FirmwareAssessment["reason"] = sdk !== META_SDK_VERSION ? "sdk_unvalidated"
    : compatibility.toUpperCase() === "DEVICE_UPDATE_REQUIRED" ? "device_update_required"
    : compatibility.toUpperCase() === "SDK_UPDATE_REQUIRED" ? "sdk_update_required"
    : compatibility.toUpperCase() !== "COMPATIBLE" ? "compatibility_unknown"
    : !firmware.trim() ? "firmware_unknown" : "sdk_compatible"
  const canCapture = reason === "sdk_compatible" || reason === "firmware_unknown"
  return {status: !canCapture ? "rejected" : reason === "firmware_unknown" ? "warning" : "supported", reason, canCapture, evidence: "sdk_reported"}
}

export type FirmwareBaseline = {deviceId: string; firmware: string; sdkVersion: string; observedAt: number}
export function parseFirmwareBaseline(value: string | null, deviceId: string): FirmwareBaseline | null {
  try {
    const b = JSON.parse(value ?? "null") as FirmwareBaseline | null
    return b && b.deviceId === deviceId && typeof b.firmware === "string" && !!b.firmware.trim() &&
      b.firmware.length <= 512 && typeof b.sdkVersion === "string" && b.sdkVersion.length <= 64 &&
      Number.isSafeInteger(b.observedAt) && b.observedAt > 0 ? b : null
  } catch { return null }
}

export type FirmwareInspection = {
  deviceId: string
  name: string
  firmware: string
  sdkVersion: string
  available: boolean
  compatibility: string
  assessment: FirmwareAssessment
  baseline: FirmwareBaseline | null
  changed: boolean
  updateOwner: "meta_companion"
  installSupported: false
  downgradeSupported: false
}

/** Persist only the first observed version. Reconnect/update must not silently replace a baseline. */
export function inspectMetaFirmware(state: MetaState, deviceId: string, saved: string | null, now: number): FirmwareInspection {
  if (state.selected !== deviceId) throw new Error("device_changed")
  const device = state.devices.find(d => d.id === deviceId)
  if (!device) throw new Error("disconnected")
  const assessment = assessMetaFirmware(state.sdkVersion, device.firmware, device.compatibility)
  const old = parseFirmwareBaseline(saved, deviceId)
  const baseline = old ?? (state.registered && device.available && assessment.status === "supported"
    ? {deviceId, firmware: device.firmware, sdkVersion: state.sdkVersion, observedAt: now} : null)
  return {deviceId, name: device.name, firmware: device.firmware, sdkVersion: state.sdkVersion,
    available: state.registered && device.available, compatibility: device.compatibility, assessment, baseline,
    changed: !!baseline && (baseline.firmware !== device.firmware || baseline.sdkVersion !== state.sdkVersion),
    updateOwner: "meta_companion", installSupported: false, downgradeSupported: false}
}
