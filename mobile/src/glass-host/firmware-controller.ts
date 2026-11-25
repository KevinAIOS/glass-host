import {inspectMetaFirmware, type FirmwareInspection} from "../../../aios/adapters/meta/firmware-policy"
import type {MetaState} from "../../../aios/adapters/meta/host-port"

export interface FirmwarePort {
  selected(): string | null
  snapshot(): Promise<MetaState>
  load(deviceId: string): string | null
  save(deviceId: string, value: string): void
}
export class FirmwareController {
  private revision = 0
  constructor(private port: FirmwarePort) {}
  cancel() { ++this.revision }
  async refresh(): Promise<FirmwareInspection | null> {
    const revision = ++this.revision
    const id = this.port.selected()
    if (!id) throw new Error("disconnected")
    const state = await this.port.snapshot()
    if (revision !== this.revision) return null
    if (this.port.selected() !== id) throw new Error("device_changed")
    const saved = this.port.load(id)
    const result = inspectMetaFirmware(state, id, saved, Date.now())
    if (result.baseline && JSON.stringify(result.baseline) !== saved)
      this.port.save(id, JSON.stringify(result.baseline))
    return result
  }
}
