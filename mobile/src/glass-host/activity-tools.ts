/**
 * What a running Activity is doing right now, from the Runtime's own tool events.
 *
 * Every word here is fixed by the phone (a static table per tool) or by the Hub's static
 * presentation table (`presentation.category`). Nothing the model wrote is shown: no tool
 * arguments, no `presentation.summary` (call summaries carry model arguments, outcome summaries
 * carry tool output), no reasoning-status labels, no instruction revisions. That keeps the card
 * deterministic and keeps model text from drifting back into what the user reads.
 */
import type {RuntimeEvent} from "../../../aios/packages/runtime-client/src/index"

export type ToolPhase = "running" | "done" | "failed"
export type ToolStep = {
  /** call_id, or the invocation when an older event has none. */
  key: string
  activityId: string | null
  toolName: string
  /** The Hub's static category for this tool (never its title/summary); "工具" when it has none. */
  category: string | null
  phase: ToolPhase
  /** Runtime time (occurred_at) of the request and of the outcome. */
  startedAt: number
  endedAt: number | null
  /** Phone time the request arrived; the card waits BRIEF_MS from here before showing it. */
  receivedAt: number
  sequence: number
}

/** A tool that is done within this time never shows on the card (no flicker); the timeline keeps it. */
export const BRIEF_MS = 500
const MAX_STEPS = 40

type Words = {label: string; done: string; failed: string}
const w = (label: string, done: string, failed: string): Words => ({label, done, failed})
/** Per tool: what it is doing (正在{label}…), what it did, and how it failed — no codes. */
const WORDS: Record<string, Words> = {
  look: w("看画面", "看过画面", "没看清"),
  look_closer: w("仔细看", "仔细看过", "没看清"),
  fast_judge: w("判断", "判断过", "没判断出"),
  web_search: w("查资料", "查过了", "没查到"),
  search_notes: w("查笔记", "查过笔记", "没查到"),
  search_documents: w("找文档", "找过文档", "没找到"),
  list_documents: w("找文档", "找过文档", "没找到"),
  read_document: w("看文档", "看过文档", "没打开"),
  list_document_versions: w("看文档版本", "看过版本", "没找到"),
  create_document: w("写文档", "写好了", "没写成"),
  append_document: w("写文档", "写好了", "没写成"),
  replace_document_section: w("改文档", "改好了", "没改成"),
  restore_document_version: w("恢复文档", "恢复好了", "没恢复成"),
  transcribe_audio: w("听写", "听写好了", "没听清"),
  start_continuous_transcription: w("开始听写", "开始听写了", "没能开始听写"),
  write_note: w("记下来", "记下了", "没记下"),
  keep_evidence: w("留存画面", "留存了", "没留存"),
  query_materials: w("翻记录", "翻过记录", "没翻到"),
  submit_output: w("整理结果", "整理好了", "没整理好"),
  submit_meeting_notes: w("整理纪要", "纪要整理好了", "没整理好"),
  search_tools: w("找工具", "找过工具", "没找到"),
  search_resources: w("找资料", "找过资料", "没找到"),
  read_resource: w("看资料", "看过资料", "没打开"),
  search_prompts: w("找工具", "找过工具", "没找到"),
  use_prompt: w("用工具", "用过工具", "没办成"),
  load_skill: w("用技能", "用过技能", "没办成"),
  find_skills: w("找技能", "找过技能", "没找到"),
  run_skill_script: w("用技能", "用过技能", "没办成"),
}
/** Control and bookkeeping calls: how the Activity runs, not what it is doing for you. */
const HIDDEN = new Set([
  "become_experience", "done", "assistant_transfer", "assistant_launch", "emit_event", "wake", "probe_echo",
  "get_background_job_status", "stop_background_job", "install_skill", "check_skill_updates", "update_skill",
])

export const isShownTool = (toolName: string) => !HIDDEN.has(toolName)

function words(step: Pick<ToolStep, "toolName" | "category">): Words {
  const known = WORDS[step.toolName]
  if (known) return known
  const category = step.category && step.category !== "工具" ? step.category.slice(0, 12) : null
  return category ? w(category, `${category}好了`, `${category}没成`) : w("处理", "处理好了", "没办成")
}

/** 「正在看画面…」/「看过画面」/「没看清」. */
export function toolPhrase(step: Pick<ToolStep, "toolName" | "category" | "phase">): string {
  const t = words(step)
  return step.phase === "running" ? `正在${t.label}…` : step.phase === "done" ? t.done : t.failed
}
/** The timeline's name for a step, without its state: 「看画面」. */
export const toolLabel = (step: Pick<ToolStep, "toolName" | "category">) => words(step).label
export const phaseLabel: Record<ToolPhase, string> = {running: "进行中", done: "完成", failed: "失败"}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null)
const time = (value: string, fallback: number) => {
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : fallback
}

/**
 * Folds one session-stream event into the session's steps. Returns the same array when the
 * event is not a tool event, so callers can skip a state update. Idempotent for replays.
 */
export function applyToolEvent(steps: ToolStep[], event: RuntimeEvent, receivedAt: number): ToolStep[] {
  if (!event.event_type.startsWith("tool.") || event.visibility !== "public") return steps
  const type = event.event_type
  const outcome = {"tool.completed": "done", "tool.failed": "failed", "tool.timeout": "failed", "tool.cancelled": "cancelled"}[type]
  if (type !== "tool.requested" && type !== "tool.started" && !outcome) return steps
  const payload = event.public_payload ?? {}
  const toolName = text(payload.tool_name)
  const key = text(payload.call_id) ?? text(event.invocation_id)
  if (!toolName || !key || !isShownTool(toolName)) return steps
  const at = time(event.occurred_at, receivedAt)
  const index = steps.findIndex((step) => step.key === key)
  const existing = index >= 0 ? steps[index] : null
  if (outcome === "cancelled") return existing ? steps.filter((_, i) => i !== index) : steps
  if (!existing) {
    const presentation = payload.presentation && typeof payload.presentation === "object" ? (payload.presentation as Record<string, unknown>) : {}
    const latency = typeof payload.latency_ms === "number" ? payload.latency_ms : null
    const step: ToolStep = {
      key,
      activityId: text(payload.activity_id) ?? text(event.activity_id) ?? text(event.correlation_id),
      toolName,
      category: text(presentation.category),
      phase: outcome === "done" ? "done" : outcome === "failed" ? "failed" : "running",
      startedAt: outcome && latency !== null ? at - latency : at,
      endedAt: outcome ? at : null,
      receivedAt,
      sequence: event.sequence,
    }
    return [...steps, step].slice(-MAX_STEPS)
  }
  if (!outcome || existing.phase !== "running") return steps
  const next = [...steps]
  next[index] = {...existing, phase: outcome as ToolPhase, endedAt: at}
  return next
}

const brief = (step: ToolStep) => step.phase === "done" && step.endedAt !== null && step.endedAt - step.startedAt < BRIEF_MS

/** The steps of one Activity, oldest first. */
export const activitySteps = (steps: ToolStep[] | undefined, activityId: string) =>
  (steps ?? []).filter((step) => step.activityId === activityId).sort((a, b) => a.sequence - b.sequence)

/**
 * The card's 「现在」 line: only the latest thing. A tool running for BRIEF_MS shows as
 * 「正在…」; a failure as its short phrase; otherwise the last finished tool in past form.
 * `recheckAt` is when a young running tool becomes old enough to show.
 */
export function nowLine(steps: ToolStep[], now: number): {text: string | null; recheckAt: number | null} {
  let recheckAt: number | null = null
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]
    if (step.phase === "running") {
      if (now - step.receivedAt >= BRIEF_MS) return {text: toolPhrase(step), recheckAt}
      recheckAt = recheckAt ?? step.receivedAt + BRIEF_MS
      continue
    }
    if (brief(step)) continue
    return {text: toolPhrase(step), recheckAt}
  }
  return {text: null, recheckAt}
}
