import type {PlaybackRecord} from "./runtime-voice"
import {SessionTurns} from "./runtime-focus"
export type OutputReceipt = {outputId: string; state: "playing" | "played" | "interrupted" | "discarded"}
export function outputReceipt(record: PlaybackRecord): OutputReceipt | null {
  if (!record.outputId?.trim() || record.outputId.length > 1024) return null
  // A display-only output reached the user on the glasses; the receipt vocabulary has no "displayed" (contract issue #8).
  const state =
    record.state === "completed" || record.state === "displayed"
      ? "played"
      : record.state === "interrupted"
      ? "interrupted"
      : ["failed", "skipped"].includes(record.state)
      ? "discarded"
      : ["streaming", "playing"].includes(record.state)
      ? "playing"
      : null
  return state ? {outputId: record.outputId, state} : null
}
/** Best-effort acknowledgements never delay local audio; transitions remain ordered per output. */
export class RuntimeOutputReceipts {
  private attempted = new Map<string, OutputReceipt["state"]>()
  private turns = new SessionTurns()
  private generation = 0
  constructor(private send: (receipt: OutputReceipt) => Promise<unknown>, private failed: (error: unknown) => void) {}
  clear() {
    this.generation++
    this.attempted.clear()
  }
  changed = (record: PlaybackRecord) => {
    const receipt = outputReceipt(record)
    if (!receipt) return
    const key = `${record.sessionId}/${receipt.outputId}`
    if (this.attempted.get(key) === receipt.state) return
    this.attempted.set(key, receipt.state)
    if (this.attempted.size > 1000) this.attempted.delete(this.attempted.keys().next().value!)
    const generation = this.generation
    void this.turns
      .run(key, async () => {
        if (generation === this.generation) await this.send(receipt)
      })
      .catch((error) => {
        if (generation === this.generation) this.failed(error)
      })
  }
}
