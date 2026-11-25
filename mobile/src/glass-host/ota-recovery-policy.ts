export type OtaRecoveryEvidence = {
  baselineDeviceId: string
  baselineBuild: string
  // These fields come from a verified device inventory, never from the downloaded manifest.
  spare?: {deviceId: string; build: string; verified: boolean}
  recovery?: {deviceId: string; build: string; verified: boolean; procedureId: string}
}

export function requireOtaRecovery(id: string, build: string, evidence: OtaRecoveryEvidence | null): void {
  if (!evidence || evidence.baselineDeviceId !== id || evidence.baselineBuild !== build)
    throw new Error("baseline_protected")
  const spare = evidence.spare
  if (spare?.verified === true && spare.deviceId.trim() && spare.deviceId !== id && spare.build === build) return
  const recovery = evidence.recovery
  if (recovery?.verified === true && recovery.deviceId === id && recovery.build === build && recovery.procedureId.trim()) return
  throw new Error("baseline_protected")
}
