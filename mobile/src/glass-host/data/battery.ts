/** A missing or out-of-range reading is unknown, never an inferred charge level. */
export function batteryLevel(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.round(value)
    : null
}

export function batterySeverity(value: number | null | undefined, charging = false): "normal" | "low" | "critical" | "unknown" {
  const level = batteryLevel(value)
  if (level === null) return "unknown"
  if (charging) return "normal"
  if (level <= 5) return "critical"
  return level <= 20 ? "low" : "normal"
}

/** Below this the glasses power off on their own; a drop at this level is 「没电」, not an ordinary disconnect. */
export const EMPTY_BATTERY_PERCENT = 3
export function batteryEmpty(value: number | null | undefined): boolean {
  const level = batteryLevel(value)
  return level !== null && level <= EMPTY_BATTERY_PERCENT
}
