import {
  isBusyGlassesConnectionStatus,
  isConnectedGlassesConnectionStatus,
  isReadyGlassesConnectionStatus,
  type GlassesConnectionStatus,
} from "@mentra/bluetooth-sdk/types"

export type {GlassesConnectionStatus}

/** True when the BLE link is established (regardless of boot state). */
export function isGlassesConnected(connection: GlassesConnectionStatus): boolean {
  return isConnectedGlassesConnectionStatus(connection)
}

/** True when connected AND the glasses OS has finished booting. */
export function isGlassesReady(connection: GlassesConnectionStatus): boolean {
  return isReadyGlassesConnectionStatus(connection)
}

/** True while the native link layer is mid scan / connect / bond. */
export function isGlassesLinkLayerBusy(connection: GlassesConnectionStatus): boolean {
  return isBusyGlassesConnectionStatus(connection)
}
