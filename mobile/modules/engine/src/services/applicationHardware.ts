import {HardwareRequirement, HardwareRequirementLevel, HardwareType} from "../types"

/**
 * Convert declared hardwareRequirements from a miniapp.json manifest into
 * runtime `HardwareRequirement[]`. Independent Hosts may honor explicit
 * optional-only declarations; other Hosts continue to require glasses.
 *
 * Malformed entries are dropped with a single warning per package so the
 * rest of the manifest still works.
 */
export function buildHardwareRequirements(
  raw: Array<{type: string; level: string; description?: string}> | undefined,
  packageName: string,
  allowPhoneOnly = false,
): HardwareRequirement[] {
  const out: HardwareRequirement[] = []
  let malformed = !Array.isArray(raw)
  const validTypes = new Set(Object.values(HardwareType) as string[])
  const validLevels = new Set(Object.values(HardwareRequirementLevel) as string[])

  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      console.warn(`APP_REGISTRY: ${packageName} has invalid hardwareRequirements (not an array); treating as []`)
    }
  } else {
    let warned = false
    for (const r of raw) {
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.type !== "string" ||
        typeof r.level !== "string" ||
        !validTypes.has(r.type) ||
        !validLevels.has(r.level)
      ) {
        malformed = true
        if (!warned) {
          console.warn(
            `APP_REGISTRY: ${packageName} has malformed hardwareRequirements entry; skipping invalid entries`,
            r,
          )
          warned = true
        }
        continue
      }
      out.push({
        type: r.type as HardwareType,
        level: r.level as HardwareRequirementLevel,
        ...(typeof r.description === "string" ? {description: r.description} : {}),
      })
    }
  }

  // Only a complete, explicit optional-only declaration may run without glasses.
  // Legacy hosts keep their original policy; missing/malformed declarations fail closed.
  const phoneOnly = allowPhoneOnly && !malformed && out.every((r) => r.level === HardwareRequirementLevel.OPTIONAL)
  if (!phoneOnly) out.push({type: HardwareType.EXIST, level: HardwareRequirementLevel.REQUIRED})
  return out
}
