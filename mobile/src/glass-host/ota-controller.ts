import type {OtaCheckCurrentGlassesResult} from "../../modules/engine/src/services/OtaUpdateCheckService"
import type {OtaInstallSnapshot} from "../../modules/engine/src/services/OtaInstallCoordinator"
import {requireOtaRecovery, type OtaRecoveryEvidence} from "./ota-recovery-policy"

export type OtaDevice = {
  id: string | null
  connected: boolean
  supported: boolean
  build: string
  battery: number
  permitted: boolean
}
export type OtaHostState = {
  phase: "idle" | "checking" | "available" | "current" | "installing" | "error"
  error: string
  version: string | null
  notes: string
  updates: string[]
  install: OtaInstallSnapshot | null
}
export interface OtaHostPort {
  recoveryEvidence(): OtaRecoveryEvidence | null
  configured(): boolean
  device(): OtaDevice
  check(): Promise<OtaCheckCurrentGlassesResult>
  prepare(result: OtaCheckCurrentGlassesResult): unknown
  attach(): void
  detach(): void
  retry(): void
  finish(): Promise<void>
  cancelPreparation(): Promise<boolean>
  snapshot(): OtaInstallSnapshot
  subscribe(listener: (snapshot: OtaInstallSnapshot) => void): () => void
}

export class OtaHostController {
  private state: OtaHostState = {phase: "idle", error: "", version: null, notes: "", updates: [], install: null}
  private listeners = new Set<() => void>()
  private checked: {result: OtaCheckCurrentGlassesResult; id: string; build: string} | null = null
  private revision = 0
  private remove: (() => void) | null = null
  constructor(private port: OtaHostPort) {}
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private update(patch: Partial<OtaHostState>) {
    this.state = {...this.state, ...patch}
    this.listeners.forEach((listener) => listener())
  }
  private requireDevice(): OtaDevice & {id: string} {
    const d = this.port.device()
    if (!d.id || !d.connected) throw new Error("disconnected")
    if (!d.supported) throw new Error("unsupported")
    if (!d.permitted) throw new Error("permission_denied")
    if (!d.build.trim()) throw new Error("missing_build")
    if (!this.port.configured()) throw new Error("source_unconfigured")
    return {...d, id: d.id}
  }
  async check(): Promise<void> {
    if (this.state.phase === "installing" || this.state.phase === "checking") return
    const revision = ++this.revision
    this.checked = null
    this.update({phase: "checking", error: "", version: null, notes: "", updates: [], install: null})
    try {
      const device = this.requireDevice()
      const result = await this.port.check()
      if (revision !== this.revision) return
      const current = this.requireDevice()
      if (current.id !== device.id || current.build !== device.build) throw new Error("device_changed")
      if (!result.hasCheckCompleted)
        throw new Error(result.checkFailureReason ?? result.skippedReason ?? "check_failed")
      // Retain the reviewed offer, not a mutable reference owned by a check adapter.
      this.checked = {result: JSON.parse(JSON.stringify(result)), id: device.id, build: current.build}
      this.update({
        phase: result.updateAvailable ? "available" : "current",
        version: result.latestVersionInfo?.versionName ?? result.releaseVersion,
        notes: result.latestVersionInfo?.releaseNotes ?? "",
        updates: result.updates,
      })
    } catch (error) {
      if (revision === this.revision)
        this.update({phase: "error", error: error instanceof Error ? error.message : "check_failed"})
    }
  }
  start(): void {
    if (this.state.phase !== "available" || !this.checked) return
    try {
      const device = this.requireDevice()
      if (device.id !== this.checked.id || device.build !== this.checked.build) throw new Error("device_changed")
      if (!Number.isFinite(device.battery) || device.battery < 25 || device.battery > 100) throw new Error("battery_low")
      requireOtaRecovery(device.id, device.build, this.port.recoveryEvidence())
      this.port.prepare(this.checked.result)
      this.remove = this.port.subscribe((install) => this.update({install}))
      this.update({phase: "installing", error: ""})
      this.port.attach()
      this.update({install: this.port.snapshot()})
    } catch (error) {
      this.remove?.()
      this.remove = null
      this.update({phase: "error", error: error instanceof Error ? error.message : "start_failed"})
    }
  }
  retry(): void {
    if (this.state.phase !== "installing" || this.state.install?.displayState !== "failed") return
    try {
      const device = this.requireDevice()
      if (this.checked?.id !== device.id || this.checked.build !== device.build) throw new Error("device_changed")
      if (!Number.isFinite(device.battery) || device.battery < 25 || device.battery > 100) throw new Error("battery_low")
      requireOtaRecovery(device.id, device.build, this.port.recoveryEvidence())
      this.port.retry()
      this.update({error: "", install: this.port.snapshot()})
    } catch (error) {
      this.update({error: error instanceof Error ? error.message : "start_failed"})
    }
  }
  async cancelPreparation(): Promise<void> {
    if (!(await this.port.cancelPreparation())) return
    ++this.revision
    this.remove?.()
    this.remove = null
    this.checked = null
    this.update({phase: "idle", error: "", install: null})
  }
  async finish(): Promise<void> {
    const install = this.state.install
    if (!install || install.continueButtonDisabled || !["complete", "failed"].includes(install.displayState)) return
    await this.port.finish()
    this.port.detach()
    this.remove?.()
    this.remove = null
    this.checked = null
    this.update({phase: "idle", error: "", install: null})
  }
  async shutdown(): Promise<void> {
    ++this.revision
    await this.port.cancelPreparation()
    this.port.detach()
    this.remove?.()
    this.remove = null
    this.checked = null
    this.update({phase: "idle", error: "", install: null})
  }
}
