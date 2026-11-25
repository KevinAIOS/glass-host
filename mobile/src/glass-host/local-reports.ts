import {createMMKV} from "react-native-mmkv"
import {redactDiagnostics} from "./diagnostic-redaction"
import type {EngineSubmitAutomaticReportInput, ReportSubmitResult} from "../../modules/engine/src/facades/reports"
const store = createMMKV({id: "aios.glass.diagnostics"})
/** Bounded, device-local diagnostics. No upload, account, or cloud token. */
export async function submitAutomaticReport(input: EngineSubmitAutomaticReportInput): Promise<ReportSubmitResult> {
  try {
    const now = Date.now()
    const key = String(redactDiagnostics(input.throttleKey ?? input.trigger.source))
    const records: {id: string; time: number; key: string; report: unknown}[] = JSON.parse(
      store.getString("reports") ?? "[]",
    )
    if (records.some((r) => r.key === key && now - r.time < (input.throttleWindowMs ?? 90000)))
      return {status: "skipped", reason: "throttled_within_window"}
    const id = `aios-local-${now}-${Math.random().toString(36).slice(2)}`
    // Gallery diagnostic metadata only; attachments and credentials are not copied.
    records.push({id, time: now, key, report: redactDiagnostics(input.report)})
    store.set("reports", JSON.stringify(redactDiagnostics(records.slice(-100))))
    return {status: "submitted", reportId: id, reportStatus: "ready"}
  } catch {
    return {status: "failed", error: "Local diagnostics storage unavailable"}
  }
}
