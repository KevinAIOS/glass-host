import {X3Error, type Json} from "./wire"

export type X3Snapshot = {
  protocol: 1
  device: {id: string; name: string}
  capabilities: {
    camera: boolean; displayText: boolean; displayScene: boolean
    microphone: boolean; speaker: boolean; input: boolean; fullDuplex: boolean
  }
  display?: X3DisplayMetrics
}
export type X3DisplayMetrics = {
  profileId: "aios-x3-text-v1"; width: 640; height: 480; fontSizePx: 32; lineHeightPx: 40
  fontFamily: "sans-serif"; maxTextElements: 8
  fontMetrics: {top: number; ascent: number; descent: number; bottom: number; latinAdvancePx: number
    cjkAdvancePx: number; hiraganaAdvancePx: number; katakanaAdvancePx: number; koreanAdvancePx: number
    cyrillicAdvancePx: number; glyphWidths: Record<string, number>}
}
const object = (value: Json | undefined): value is {[key: string]: Json} =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Never turn a truthy string or missing field into a hardware capability. */
export function parseX3Snapshot(value: Json): X3Snapshot {
  if (!object(value) || value.protocol !== 1 || !object(value.device) || !object(value.capabilities))
    throw new X3Error("invalid_snapshot")
  const {id, name} = value.device, caps = value.capabilities
  if (typeof id !== "string" || !id.trim() || id.length > 128 ||
      typeof name !== "string" || !name.trim() || name.length > 256 ||
      ["camera", "displayText", "displayScene", "microphone", "speaker", "input", "fullDuplex"]
        .some(key => typeof caps[key] !== "boolean")) throw new X3Error("invalid_snapshot")
  const display = value.display === undefined ? undefined : parseDisplay(value.display)
  if (caps.displayScene && !display) throw new X3Error("invalid_display_metrics")
  return {protocol: 1, device: {id, name}, ...(display ? {display} : {}), capabilities: {
    camera: caps.camera as boolean, displayText: caps.displayText as boolean,
    displayScene: caps.displayScene as boolean, microphone: caps.microphone as boolean,
    speaker: caps.speaker as boolean, input: caps.input as boolean, fullDuplex: caps.fullDuplex as boolean,
  }}
}

function parseDisplay(value: Json): X3DisplayMetrics {
  const invalid = () => {throw new X3Error("invalid_display_metrics")}
  if (!object(value) || value.profileId !== "aios-x3-text-v1" || value.width !== 640 || value.height !== 480 ||
      value.fontSizePx !== 32 || value.lineHeightPx !== 40 || value.fontFamily !== "sans-serif" ||
      value.maxTextElements !== 8 || !object(value.fontMetrics)) return invalid()
  const metrics = value.fontMetrics
  for (const key of ["top", "ascent", "descent", "bottom"])
    if (typeof metrics[key] !== "number" || !Number.isFinite(metrics[key]) || Math.abs(metrics[key] as number) > 128) return invalid()
  if ((metrics.top as number) > (metrics.ascent as number) || (metrics.ascent as number) >= 0 ||
      (metrics.descent as number) < 0 || (metrics.bottom as number) < (metrics.descent as number)) return invalid()
  for (const key of ["latinAdvancePx", "cjkAdvancePx", "hiraganaAdvancePx", "katakanaAdvancePx", "koreanAdvancePx", "cyrillicAdvancePx"])
    if (typeof metrics[key] !== "number" || !Number.isFinite(metrics[key]) || (metrics[key] as number) <= 0 || (metrics[key] as number) > 128) return invalid()
  if (!object(metrics.glyphWidths) || Object.keys(metrics.glyphWidths).length !== 95) return invalid()
  for (let code = 32; code <= 126; code++) {
    const width = metrics.glyphWidths[String.fromCharCode(code)]
    if (typeof width !== "number" || !Number.isFinite(width) || width <= 0 || width > (metrics.latinAdvancePx as number)) return invalid()
  }
  return JSON.parse(JSON.stringify(value)) as X3DisplayMetrics
}
