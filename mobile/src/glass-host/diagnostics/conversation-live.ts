import type {ConversationMessage, FormalOutput} from "../../../../aios/packages/runtime-client/src/index"
import type {ConversationData, ConversationReply, ConversationTurn, Metric} from "./conversation-data"

const safeId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(v)
const publicRow = (v: object) => !("visibility" in v) || v.visibility === "public"
const publicText = (v: unknown) => typeof v === "string" ? v.slice(0, 100_000) : ""
const missingMetric = (): Metric => ({milliseconds: null, basis: "live_snapshot_no_timing_evidence", missingReason: "awaiting_trace_evidence"})
const copyMetric = (m: Metric): Metric => ({milliseconds: m.milliseconds, basis: m.basis, missingReason: m.missingReason,
  start: m.start, end: m.end, clockKey: m.clockKey})
const copyReply = (r: ConversationReply): ConversationReply => ({id: r.id, runId: r.runId, text: publicText(r.text), firstTextAt: r.firstTextAt})
function copyTurn(t: ConversationTurn): ConversationTurn {
  return {id: t.id, at: t.at, text: publicText(t.text), replies: t.replies.map(copyReply), status: t.status, total: copyMetric(t.total),
    stages: {activitySnapshot: copyMetric(t.stages.activitySnapshot), sentenceBuffer: copyMetric(t.stages.sentenceBuffer), asr: copyMetric(t.stages.asr), submission: copyMetric(t.stages.submission), serverAdmission: copyMetric(t.stages.serverAdmission),
      dispatchToFirstText: copyMetric(t.stages.dispatchToFirstText), serverFirstText: copyMetric(t.stages.serverFirstText), voice: copyMetric(t.stages.voice)},
    asrSource: t.asrSource, missing: t.missing.slice(), guardianLoad: {enabled: t.guardianLoad.enabled, conditions: t.guardianLoad.conditions}}
}
function newTurn(message: ConversationMessage): ConversationTurn {
  return {id: message.message_id, at: message.created_at, text: messageText(message), replies: [], status: "waiting", total: missingMetric(),
    stages: {activitySnapshot: missingMetric(), sentenceBuffer: missingMetric(), asr: missingMetric(), submission: missingMetric(), serverAdmission: missingMetric(), dispatchToFirstText: missingMetric(), serverFirstText: missingMetric(), voice: missingMetric()},
    asrSource: "unknown", missing: ["awaiting_trace_evidence", "phoneEndToEnd", "asr", "submission", "serverAdmission", "dispatchToFirstText", "serverFirstText", "voice", "activitySnapshot", "sentenceBuffer"],
    guardianLoad: {enabled: null, conditions: null}}
}
function messageText(message: ConversationMessage) {
  return message.content_parts.filter(p => p.type === "text" && publicRow(p)).map(p => p.type === "text" ? publicText(p.text) : "").join("\n")
}
/** Public display overlay only. Snapshot outputs are already accumulated by RuntimeWorkbench. */
export function mergeLiveConversation(data: ConversationData | null, sessionId: string,
  history: readonly ConversationMessage[], outputs: readonly FormalOutput[]): ConversationData {
  if (!safeId(sessionId)) throw new Error("INVALID_CONVERSATION_SESSION_ID")
  const source = data?.sessionId === sessionId ? data : null
  const turns = source?.turns.map(copyTurn) ?? [], byId = new Map(turns.map(t => [t.id, t]))
  const runOwners = new Map<string, Set<string>>()
  const bind = (runId: string | null, id: string) => {if (!safeId(runId)) return;const owners = runOwners.get(runId) ?? new Set<string>();owners.add(id);runOwners.set(runId, owners)}
  for (const t of turns) for (const r of t.replies) bind(r.runId, t.id)
  const messages = history.filter(m => m.session_id === sessionId && safeId(m.message_id) && publicRow(m))
  for (const m of messages) if (m.role === "user") {
    let t = byId.get(m.message_id)
    if (!t) {t = newTurn(m);turns.push(t);byId.set(t.id, t)}
    bind(m.run_id, t.id)
  }
  // A history assistant is usable only when its own ID is already an exact output ID.
  for (const m of messages) if (m.role === "assistant") for (const t of turns) {
    const existing = t.replies.find(r => r.id === m.message_id && (!r.runId || r.runId === m.run_id))
    if (existing) existing.text = messageText(m) || existing.text
  }
  const latest = new Map<string, FormalOutput>()
  for (const o of outputs) if (o.session_id === sessionId && safeId(o.output_id) && publicRow(o)) {
    const prior = latest.get(o.output_id)
    if (!prior || o.sequence >= prior.sequence) latest.set(o.output_id, o)
  }
  for (const o of latest.values()) {
    const matchingIds = turns.filter(t => t.replies.some(r => r.id === o.output_id))
    const exact = matchingIds.filter(t => t.replies.some(r => r.id === o.output_id && (!r.runId || r.runId === o.run_id)))
    const owners = safeId(o.run_id) ? runOwners.get(o.run_id) : undefined
    const t = exact.length === 1 ? exact[0] : matchingIds.length === 0 && owners?.size === 1 ? byId.get([...owners][0]) : undefined
    if (!t) continue
    const existing = t.replies.find(r => r.id === o.output_id)
    if (existing) existing.text = publicText(o.text) || existing.text
    else t.replies.push({id: o.output_id, runId: safeId(o.run_id) ? o.run_id : null, text: publicText(o.text), firstTextAt: null})
    if (o.phase === "failed" || o.phase === "cancelled") t.status = "failed"
    else if (t.status !== "failed" && t.replies.some(r => r.text.trim())) t.status = "answered"
  }
  return {sessionId, turns, warnings: source?.warnings.slice() ?? [], guardians: source?.guardians.map(g => ({id: g.id,
    runIds: g.runIds.slice(), outputIds: g.outputIds.slice(), replies: g.replies.map(copyReply), total: copyMetric(g.total),
    hasFrame: g.hasFrame, hasConfirmation: g.hasConfirmation, hasPlayback: g.hasPlayback, missing: g.missing.slice()})) ?? []}
}
