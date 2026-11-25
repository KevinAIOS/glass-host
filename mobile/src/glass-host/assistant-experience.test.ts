import type {ActivityView, ConversationMessage, FormalOutput} from "../../../aios/packages/runtime-client/src/index"
import {assistantExperience, isAssistantExperienceActivity, packagedActivity, withoutAssistant} from "./assistant-experience"

const STARTED = "2026-10-07T05:08:00Z"
const activity = (over: Partial<ActivityView> & {experience_slug?: string} = {}): ActivityView => ({
  activity_id: "activity_media",
  session_id: "s1",
  instruction: "你是「可乐」",
  source_id: "src",
  status: "active",
  experience_product_id: "experience:kola",
  experience_slug: "kola",
  experience_mode: "guardian",
  policy: {policy_id: "p", visual: {source_enabled: true}, audio: {source_enabled: false}},
  started_at: STARTED,
  stopped_at: null,
  ...over,
})
const chatOnly = activity({activity_id: "activity_chat", policy: {policy_id: "c", visual: {source_enabled: false}, audio: {source_enabled: false}}})
const output = (over: Partial<FormalOutput>): FormalOutput => ({
  output_id: "o1", event_id: "e1", sequence: 1, session_id: "s1", activity_id: "activity_media", run_id: null,
  phase: "completed", delivery_kind: "notification", text: "锅开了", replayed: false, ...over,
})
const message = (role: "user" | "assistant", text: string, at: string): ConversationMessage => ({
  message_id: `${role}-${at}`, session_id: "s1", run_id: "r", role, content_parts: [{type: "text", text}], created_at: at,
})
const empty = {activities: {}, outputs: {}, histories: {}}

describe("可乐 on 正在发生", () => {
  it("plain chat (conversation-only Activity) has no card", () => {
    expect(isAssistantExperienceActivity(chatOnly)).toBe(false)
    expect(assistantExperience({...empty, activities: {s1: chatOnly}})).toBeNull()
  })
  it("after become_experience (a media Activity) it has one; its task is the user's own words, never the model's", () => {
    const view = assistantExperience({
      ...empty,
      activities: {s1: activity()},
      histories: {s1: [message("user", "帮我留意一下锅", "2026-10-07T05:07:50Z")]},
    })
    expect(view).toMatchObject({name: "可乐", task: "帮我留意一下锅", startedAt: Date.parse(STARTED), steps: []})
  })
  it("carries only this Activity's tool steps", () => {
    const step = (key: string, activityId: string, sequence: number) => ({
      key, activityId, toolName: "look", category: null, phase: "done" as const, startedAt: 0, endedAt: 900, receivedAt: 0, sequence,
    })
    const view = assistantExperience({
      ...empty,
      activities: {s1: activity()},
      toolSteps: {s1: [step("b", "activity_media", 4), step("chat", "activity_chat", 2), step("a", "activity_media", 3)]},
    })
    expect(view?.steps.map((s) => s.key)).toEqual(["a", "b"])
  })
  it("a stopped or missing Activity has no card (any end reason)", () => {
    for (const status of ["stopping", "stopped", "failed"] as const)
      expect(assistantExperience({...empty, activities: {s1: activity({status})}})).toBeNull()
    expect(assistantExperience({...empty, activities: {s1: null}})).toBeNull()
  })
  it("other Experiences' Activities never make the assistant card", () => {
    const other = activity({experience_product_id: "experience:translate", experience_slug: "translate"})
    expect(assistantExperience({...empty, activities: {s1: other}})).toBeNull()
  })
  it("says only what it said in this Experience, in order; falls back to what was asked", () => {
    const view = assistantExperience({
      activities: {s1: activity()},
      outputs: {s1: [
        output({output_id: "o2", sequence: 5, text: "还没开"}),
        output({output_id: "o1", sequence: 3, text: "我看着呢"}),
        output({output_id: "old", sequence: 1, activity_id: "activity_chat", text: "好的"}),
        output({output_id: "x", sequence: 6, phase: "cancelled", text: "被打断"}),
      ]},
      histories: {s1: [message("user", "帮我盯着锅", "2026-10-07T05:07:50Z"), message("user", "后来的话", "2026-10-07T05:09:00Z")]},
    })
    expect(view?.said.map((s) => s.text)).toEqual(["我看着呢", "还没开"])
    expect(view?.task).toBe("帮我盯着锅")
  })
  it("the Hub's /home rows lose the assistant (its 「守候中」 row whose page is 已卸载)", () => {
    expect(withoutAssistant([{slug: "kola"}, {slug: "translate"}])).toEqual([{slug: "translate"}])
  })
  it("a packaged Experience's live Activity: its declared summary as the task, its own steps", () => {
    const objects = activity({activity_id: "a_obj", session_id: "s2", experience_product_id: "experience:object-memory", experience_slug: "object-memory"})
    const state = {
      ...empty,
      activities: {s1: activity(), s2: objects},
      experiences: [{product_id: "experience:object-memory", name: "物品记忆", summary: "记住物品出现和移动的位置"}],
    }
    expect(packagedActivity(state, "object-memory")).toMatchObject({task: "记住物品出现和移动的位置", steps: []})
    expect(packagedActivity({...state, activities: {s2: {...objects, status: "stopped"}}}, "object-memory")).toBeNull()
    expect(packagedActivity(state, "translate")).toBeNull()
  })
})
