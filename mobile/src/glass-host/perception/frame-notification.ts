/** Metadata-only source wakeups. Capture provenance still comes from the camera. */
export type FrameNotification = {deviceId: string; generation: number; sequence: number; emittedAtMs: number}
export class FrameNotificationGate {
  private after = Date.now()
  private generation = -1
  private sequence = -1
  reset(at = Date.now()) {this.after = at; this.generation = -1; this.sequence = -1}
  accept(event: FrameNotification, deviceId: string | null | undefined): string | null {
    if (!deviceId || event.deviceId !== deviceId || !Number.isFinite(event.emittedAtMs) || event.emittedAtMs < this.after ||
        !Number.isSafeInteger(event.generation) || event.generation < 0 || !Number.isSafeInteger(event.sequence) || event.sequence < 1 ||
        event.generation < this.generation || (event.generation === this.generation && event.sequence <= this.sequence)) return null
    this.generation = event.generation; this.sequence = event.sequence
    return `${deviceId}:${event.generation}:${event.sequence}`
  }
}
