import {File, Paths} from "expo-file-system"
import {redactDiagnostics} from "./diagnostic-redaction"
import type {MiniappRuntimeDiagnosticSnapshot} from "../../modules/engine/src/utils/miniappDiagnostics"

/** Bounded Host-private resource counters; no credentials, audio or image data. */
export function recordSessionSnapshot(
  operation: "start" | "stop",
  packageName: string,
  snapshot: MiniappRuntimeDiagnosticSnapshot,
): void {
  try {
    const file = new File(Paths.cache, "aios-session-state.json")
    let records: unknown[] = []
    if (file.exists && file.size < 512_000) {
      try {
        const saved: unknown = JSON.parse(file.textSync())
        if (Array.isArray(saved)) records = saved.slice(-31)
      } catch {
        // A partial or evicted diagnostic must never prevent an application stop.
      }
    }
    records.push({recordedAt: Date.now(), operation, packageName, snapshot})
    file.write(JSON.stringify(redactDiagnostics(records)))
  } catch {
    console.warn("Local session diagnostics unavailable")
  }
}
