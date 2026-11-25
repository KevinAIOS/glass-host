import type {BluetoothSdkModule as BluetoothSdkPublicModule, PublicGlassesStatus} from "@mentra/bluetooth-sdk"

type Source = Pick<BluetoothSdkPublicModule, "getGlassesStatus" | "subscribeGlassesStatus">

export function applyDeviceStatusIfChanged(
  current: PublicGlassesStatus & {setGlassesInfo(status: Partial<PublicGlassesStatus>): void},
  status: Partial<PublicGlassesStatus>,
): void {
  if (
    Object.entries(status).some(
      ([key, value]) => JSON.stringify(current[key as keyof typeof current]) !== JSON.stringify(value),
    )
  )
    current.setGlassesInfo(status)
}

/** Instance-owned form of GlassesStatusProjection's device leg. Events win over stale hydration. */
export class DeviceStatusProjection {
  private unsubscribe: (() => void) | null = null
  private run = 0
  private revision = 0
  private request = 0
  constructor(private source: Source, private publish: (status: Partial<PublicGlassesStatus>, live: boolean) => void) {}

  async start(): Promise<void> {
    if (this.unsubscribe) return
    const run = ++this.run
    this.unsubscribe = this.source.subscribeGlassesStatus((status) => {
      if (run !== this.run) return
      this.revision++
      this.publish(status, true)
    })
    await this.refresh()
  }

  async refresh(): Promise<void> {
    const run = this.run,
      revision = this.revision,
      request = ++this.request
    const status = await this.source.getGlassesStatus()
    if (this.unsubscribe && run === this.run && revision === this.revision && request === this.request)
      this.publish(status, false)
  }

  stop(): void {
    this.run++
    this.unsubscribe?.()
    this.unsubscribe = null
  }
}
