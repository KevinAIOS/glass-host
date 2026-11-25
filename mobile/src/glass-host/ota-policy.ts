import {isAllowedEndpoint} from "../../../aios/platform/network-policy"

export const OTA_SKU = "mentra-live-k900"
const ASG_PACKAGE = "com.mentra.asg_client"

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OTA manifest")
  return value as Record<string, unknown>
}
function nonempty(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing OTA release metadata")
}
export function validateOtaEndpoint(value: string): void {
  if (!isAllowedEndpoint(value)) throw new Error("OTA source is not permitted")
  const url = new URL(value)
  const host = url.hostname
  const local =
    host === "localhost" ||
    host === "127.0.0.1" ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  if (url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && local)))
    throw new Error("OTA requires HTTPS or a local network source")
}

/** The independent release source supplies an explicit SKU and immutable content hashes. */
export function createOtaPolicy(manifestUrl: string | null) {
  const pin = manifestUrl?.trim() || null
  const validateUrl = (value: string) => {
    validateOtaEndpoint(value)
    if (!pin || new URL(value).origin !== new URL(pin).origin) throw new Error("OTA source changed origin")
  }
  return {
    manifestUrl: pin,
    validateUrl,
    validateManifest(value: unknown): void {
      const manifest = object(value)
      if (object(manifest.aios).sku !== OTA_SKU) throw new Error("OTA manifest targets another glasses SKU")
      nonempty(manifest.releaseVersion)
      const apps = object(manifest.apps)
      if (Object.keys(apps).some((name) => name !== ASG_PACKAGE)) throw new Error("Unexpected OTA application")
      const app = object(apps[ASG_PACKAGE])
      if (!Number.isSafeInteger(app.versionCode) || Number(app.versionCode) <= 0)
        throw new Error("Invalid OTA version code")
      nonempty(app.versionName)
      if (!Number.isSafeInteger(app.apkSize) || Number(app.apkSize) <= 0) throw new Error("Invalid OTA size")
      const artifact = (entry: Record<string, unknown>, url: unknown) => {
        nonempty(url)
        validateUrl(url)
        if (typeof entry.sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(entry.sha256))
          throw new Error("OTA artifact requires a SHA-256 digest")
      }
      artifact(app, app.apkUrl)
      if (app.downloadUrl !== undefined && app.downloadUrl !== app.apkUrl)
        throw new Error("Conflicting OTA artifact URLs")
      if (manifest.mtk_patches !== undefined) {
        if (!Array.isArray(manifest.mtk_patches)) throw new Error("Invalid MTK patch list")
        for (const value of manifest.mtk_patches) {
          const patch = object(value)
          nonempty(patch.start_firmware)
          nonempty(patch.end_firmware)
          artifact(patch, patch.url)
          if (patch.firmwareUrl !== undefined && patch.firmwareUrl !== patch.url)
            throw new Error("Conflicting MTK artifact URLs")
        }
      }
      if (manifest.bes_firmware !== undefined) {
        const firmware = object(manifest.bes_firmware)
        nonempty(firmware.version)
        artifact(firmware, firmware.url)
        if (firmware.firmwareUrl !== undefined && firmware.firmwareUrl !== firmware.url)
          throw new Error("Conflicting BES artifact URLs")
      }
    },
  }
}
