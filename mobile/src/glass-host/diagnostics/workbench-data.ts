import type {RuntimeClient} from "../../../../aios/packages/runtime-client/src/client"
import type {ConversationMessage} from "../../../../aios/packages/runtime-client/src/types"
import {nativeCodeGroups, parseEndToEndTimings} from "./end-to-end"
import {guardianTraceIds} from "./guardian-trace"
import {parsePhoneEvidence, type PhoneKnownOutput} from "./phone-evidence"
import {projectRealtimeTraces} from "./realtime-trace"

/** Read-only, selected-session access. Never selects focus or attaches a stream. */
export async function loadWorkbenchSession(client: Pick<RuntimeClient, "sessions" | "runs">, sessionId: string, runId?: string | null, phoneSnapshot = "", native?: {
  bindFrame(traceId: string, sessionId: string, runId: string): void
  bindInput(messageId: string, sessionId: string, runId: string): void
  read(): string
}) {
  if (sessionId.startsWith("code:")) {
    const group = nativeCodeGroups(phoneSnapshot).find(group => group.id === sessionId)
    const runIds = group?.runIds ?? []
    const timings = parseEndToEndTimings(phoneSnapshot, sessionId, runIds)
    const traces = projectRealtimeTraces([], [], {localTimings: parsePhoneEvidence(phoneSnapshot, sessionId,
      runIds.map(id => ({session_id: sessionId, run_id: id, output_id: id.slice(5)})))})
      .filter(trace => trace.runId && runIds.includes(trace.runId))
      .map(trace => ({...trace, endToEnd: timings.get(trace.runId!)}))
    return {selectedRunId: traces.some(trace => trace.runId === runId) ? runId : traces.at(-1)?.runId ?? null,
      traces, messages: [{role: "assistant", text: "本地代码播报诊断记录；此编号不是 Runtime run。只显示可精确关联的计时，不读取开发者私有数据。"}]}
  }
  const [session, history] = await Promise.all([client.sessions.get(sessionId), client.sessions.history(sessionId)])
  if (session.session_id !== sessionId) throw new Error("会话响应不匹配")
  const runs = session.runs.filter(run => run.session_id === sessionId).slice(-100)
  const selected = runs.find(run => run.run_id === runId) ?? runs.at(-1)
  const events = selected ? (await client.runs.events(selected.run_id)).filter(event => event.session_id === sessionId && event.run_id === selected.run_id) : []
  const messageIds = new Set<string>()
  for (const event of events) {
    if (event.visibility !== "public" || !event.run_id) continue
    if (event.event_type === "diagnostic.input.trace" && typeof event.public_payload.client_message_id === "string") {
      messageIds.add(event.public_payload.client_message_id)
      try {native?.bindInput(event.public_payload.client_message_id, sessionId, event.run_id)} catch { /* Diagnostic only. */ }
    }
    if (event.event_type === "diagnostic.guardian.trace")
      for (const traceId of guardianTraceIds(event.public_payload)) {
        try {native?.bindFrame(traceId, sessionId, event.run_id)} catch { /* Diagnostic only. */ }
      }
  }
  try {if (native) phoneSnapshot = native.read()} catch { /* Preserve current snapshot. */ }
  const outputs: PhoneKnownOutput[] = []
  for (const event of events) {
    const outputId = event.public_payload.output_id
    if (typeof outputId === "string" && event.run_id) outputs.push({output_id: outputId, session_id: sessionId, run_id: event.run_id})
  }
  const endToEnd = parseEndToEndTimings(phoneSnapshot, sessionId, runs.map(run => run.run_id))
  return {
    selectedRunId: selected?.run_id ?? null,
    traces: projectRealtimeTraces(events, runs, {localTimings: parsePhoneEvidence(phoneSnapshot, sessionId, outputs)}).map(trace => ({...trace, endToEnd: endToEnd.get(trace.runId ?? "")})),
    messages: publicMessages(history.map(message => messageIds.has(message.message_id) ? {...message, run_id: selected!.run_id} : message), sessionId),
  }
}
export function publicMessages(history: readonly ConversationMessage[], sessionId: string) {
  return history.filter(message => message.session_id === sessionId && (message.role === "user" || message.role === "assistant"))
    .slice(-200).map(message => ({role: message.role, runId: message.run_id,
      text: message.content_parts.filter(part => part.type === "text").map(part => part.text).join("\n")}))
}
export type WorkbenchAction = {type: "select-session"; sessionId: string} | {type: "select-run"; runId: string} | {type: "refresh" | "toggle-live"}
export function parseWorkbenchAction(raw: string): WorkbenchAction | null {
  if (raw.length > 1000) return null
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    if (value.type === "refresh" || value.type === "toggle-live") return {type: value.type}
    const key = value.type === "select-session" ? "sessionId" : value.type === "select-run" ? "runId" : null
    if (!key || typeof value[key] !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value[key])) return null
    return key === "sessionId" ? {type: "select-session", sessionId: value[key]} : {type: "select-run", runId: value[key]}
  } catch {return null}
}
