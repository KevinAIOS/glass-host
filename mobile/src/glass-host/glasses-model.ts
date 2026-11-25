export type GlassesArtworkModel = "wayfarer" | "headliner" | "scriber" | "blayzer" | "x3-pro"

/** DAT currently reports the device family and a user-visible name, not its frame SKU or color. */
export function glassesArtworkModel(name?: string, profile?: string): GlassesArtworkModel {
  if (profile === "aios.device.rayneo-x3-pro" || (!profile && /(?:rayneo|雷鸟).*x3[\s_-]*pro|^aios[_ -]x3(?:[_ -]|$)/i.test(name ?? ""))) return "x3-pro"
  const value = name?.toLowerCase() ?? ""
  if (value.includes("headliner")) return "headliner"
  if (value.includes("scriber")) return "scriber"
  if (value.includes("blayzer") || value.includes("blazer")) return "blayzer"
  return "wayfarer"
}

/**
 * Product renders follow the adapter profile, then a recognizable family name.
 * Other hardware must not inherit a Ray-Ban or X3 model image.
 */
export function glassesHasArtwork(name?: string, profile?: string): boolean {
  if (profile === "aios.device.meta-rayban" || profile === "aios.device.rayneo-x3-pro") return true
  if (profile) return false
  if (glassesArtworkModel(name) === "x3-pro") return true
  const value = name?.toLowerCase() ?? ""
  return /ray-?ban|rb meta/.test(value)
}
