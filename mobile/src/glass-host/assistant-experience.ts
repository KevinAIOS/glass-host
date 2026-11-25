/**
 * 可乐 (the system assistant) on the home screen's 正在发生.
 *
 * In one question, one answer 可乐 runs a conversation-only Activity: no media, no card. Only after
 * become_experience does it run an Activity with a media track (assistant_media); that Activity is
 * its Experience, shown like any running Experience from the Runtime Workbench's own Activity state
 * (controller snapshot `activities`, kept current by snapshots, polls and agent.activity.stopped).
 * The Hub's /home lists any running assistant Activity as a guardian (「守候中」) row whose page is
 * 「已卸载」, so those rows are left out here and the card comes from the workbench instead.
 */
import type {ActivityView, ConversationMessage, FormalOutput} from "../../../aios/packages/runtime-client/src/index"
import {activitySteps, type ToolStep} from "./activity-tools"

/** The assistant Experience packages (Hub experiences/assistant/*). Replacing the assistant only changes its model. */
export const ASSISTANT_SLUGS: ReadonlySet<string> = new Set(["kola"])
const ASSISTANT_NAMES: Record<string, string> = {kola: "可乐"}

export const isAssistantSlug = (slug: string | null | undefined) => !!slug && ASSISTANT_SLUGS.has(slug)

export function activitySlug(activity: Pick<ActivityView, "experience_product_id"> & {experience_slug?: unknown}): string | null {
  if (typeof activity.experience_slug === "string" && activity.experience_slug) return activity.experience_slug
  const product = activity.experience_product_id
  return product ? product.replace(/^experience:/, "") : null
}

/** 可乐 has become an Experience: its live Activity observes the glasses (not the conversation-only one). */
export function isAssistantExperienceActivity(activity: ActivityView | null | undefined): activity is ActivityView {
  if (!activity || !["active", "starting"].includes(activity.status)) return false
  if (!isAssistantSlug(activitySlug(activity))) return false
  const policy = activity.policy as {visual?: {source_enabled?: unknown}; audio?: {source_enabled?: unknown}} | undefined
  return policy?.visual?.source_enabled === true || policy?.audio?.source_enabled === true
}

/** /home rows without the assistant: its card comes from its Experience Activity, not from the Hub list. */
export function withoutAssistant<T extends {slug: string}>(rows: T[]): T[] {
  return rows.filter((row) => !isAssistantSlug(row.slug))
}

export type AssistantSaid = {id: string; text: string; done: boolean}
export type AssistantExperienceView = {
  activity: ActivityView
  name: string
  /**
   * 任务: the user's own request that started it, word for word. Not the become_experience `task`:
   * that argument is written by the model, and the card shows no model-written text.
   */
  task: string | null
  startedAt: number
  /** What it said in this Experience, oldest first. */
  said: AssistantSaid[]
  /** Its tool steps, oldest first (runtime words only). */
  steps: ToolStep[]
}
type WorkbenchSlice = {
  activities: Record<string, ActivityView | null>
  outputs: Record<string, FormalOutput[]>
  histories: Record<string, ConversationMessage[]>
  toolSteps?: Record<string, ToolStep[]>
  experiences?: {product_id: string; name: string; summary?: string}[]
}

const textOf = (message: ConversationMessage) =>
  message.content_parts.map((part) => (part.type === "text" ? part.text : "")).join("").trim()

export function assistantExperience(state: WorkbenchSlice): AssistantExperienceView | null {
  const activity = Object.values(state.activities).find(isAssistantExperienceActivity)
  if (!activity) return null
  const slug = activitySlug(activity)!
  const startedAt = Date.parse(activity.started_at)
  const history = state.histories[activity.session_id] ?? []
  // The last thing the user asked before it began.
  const asked = [...history]
    .reverse()
    .find((m) => m.role === "user" && (!Number.isFinite(startedAt) || Date.parse(m.created_at) <= startedAt) && textOf(m))
  const said = (state.outputs[activity.session_id] ?? [])
    .filter((o) => o.activity_id === activity.activity_id && o.text.trim() && !["cancelled", "failed"].includes(o.phase))
    .sort((a, b) => a.sequence - b.sequence)
    .map((o) => ({id: o.output_id, text: o.text.trim(), done: o.phase === "completed"}))
  return {
    activity,
    name:
      ASSISTANT_NAMES[slug] ??
      state.experiences?.find((p) => p.product_id === activity.experience_product_id)?.name ??
      slug,
    task: asked ? textOf(asked).slice(0, 200) : null,
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    said,
    steps: activitySteps(state.toolSteps?.[activity.session_id], activity.activity_id),
  }
}

export type PackagedActivityView = {
  activity: ActivityView
  /** 任务: what the Experience's package declares it does (its summary), never model text. */
  task: string | null
  steps: ToolStep[]
}
/** A packaged Experience's live Activity on this phone (matched by slug), with its tool steps. */
export function packagedActivity(state: WorkbenchSlice, slug: string): PackagedActivityView | null {
  const activity = Object.values(state.activities).find(
    (item): item is ActivityView => !!item && ["active", "starting"].includes(item.status) && activitySlug(item) === slug,
  )
  if (!activity) return null
  const summary = state.experiences?.find((p) => p.product_id === activity.experience_product_id)?.summary
  return {
    activity,
    task: typeof summary === "string" && summary.trim() ? summary.trim().slice(0, 120) : null,
    steps: activitySteps(state.toolSteps?.[activity.session_id], activity.activity_id),
  }
}
