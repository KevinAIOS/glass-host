import {expect, test} from "bun:test"
import type {ConversationMessage, FormalOutput} from "../../../../aios/packages/runtime-client/src/index"
import type {ConversationData} from "./conversation-data"
import {mergeLiveConversation} from "./conversation-live"
const user = (id = "m", run = "r"): ConversationMessage => ({message_id: id, session_id: "s", run_id: run, role: "user", created_at: "2026-10-22T00:00:00Z", content_parts: [{type: "text", text: "识别出的用户输入"}]})
const output = (id = "o", run = "r"): FormalOutput => ({output_id: id, run_id: run, session_id: "s", event_id: "e", sequence: 2,
  activity_id: null, phase: "delta", delivery_kind: "direct_response", text: "流式公开回复", replayed: false})
test("live user and accumulated public output appear before trace, with every timing explicitly absent", () => {
  const merged = mergeLiveConversation(null, "s", [user()], [output()]), t = merged.turns[0]
  expect(t.text).toBe("识别出的用户输入");expect(t.replies[0].text).toBe("流式公开回复")
  expect(t.status).toBe("answered");expect(t.total.milliseconds).toBeNull()
  expect(Object.values(t.stages).every(m => m.milliseconds === null)).toBe(true)
  expect(t.missing).toContain("awaiting_trace_evidence")
  expect(t.replies[0].firstTextAt).toBeNull()
})
test("same message updates in place and keeps API timing; output phase never creates a playback time", () => {
  const source = mergeLiveConversation(null, "s", [user()], [output()])
  source.turns[0].total = {milliseconds: 5200, basis: "real_phone_clock", missingReason: null}
  source.turns[0].stages.voice = {milliseconds: 900, basis: "real_phone_voice", missingReason: null}
  const updated = mergeLiveConversation(source, "s", [user(), user()], [{...output(), phase: "completed", text: "最终完整回复"}])
  expect(updated.turns).toHaveLength(1);expect(updated.turns[0].replies).toHaveLength(1)
  expect(updated.turns[0].replies[0].text).toBe("最终完整回复")
  expect(updated.turns[0].total).toEqual(source.turns[0].total)
  expect(updated.turns[0].stages.voice).toEqual(source.turns[0].stages.voice)
  expect(source.turns[0].replies[0].text).toBe("流式公开回复")
  expect(mergeLiveConversation(null, "s", [user()], [{...output(), phase: "completed"}]).turns[0].total.milliseconds).toBeNull()
})
test("ambiguous runs, other sessions and conflicting output bindings never guess a target turn", () => {
  expect(mergeLiveConversation(null, "s", [user("m1"), user("m2")], [output()]).turns.every(t => !t.replies.length)).toBe(true)
  expect(mergeLiveConversation(null, "s", [user()], [output("o", "unrelated")]).turns[0].replies).toHaveLength(0)
  expect(mergeLiveConversation(null, "s", [{...user(), session_id: "other"}], [output()]).turns).toHaveLength(0)
  const source = mergeLiveConversation(null, "s", [user()], [output()])
  const merged = mergeLiveConversation(source, "s", [user("new", "other")], [output("o", "other")])
  expect(merged.turns[0].replies[0].text).toBe("流式公开回复");expect(merged.turns[1].replies).toHaveLength(0)
  expect(mergeLiveConversation({...source, sessionId: "other"}, "s", [], []).turns).toHaveLength(0)
})
test("history assistant is used only by exact known output ID, not shared run or nearby text", () => {
  const source = mergeLiveConversation(null, "s", [user()], [output()])
  const assistant: ConversationMessage = {...user("unknown"), role: "assistant", content_parts: [{type: "text", text: "历史答案"}]}
  expect(mergeLiveConversation(source, "s", [assistant], []).turns[0].replies[0].text).toBe("流式公开回复")
  expect(mergeLiveConversation(source, "s", [{...assistant, message_id: "o"}], []).turns[0].replies[0].text).toBe("历史答案")
})
test("private extras, nonpublic records, images and hidden content never enter display projection", () => {
  const message = user();Object.assign(message, {secret: "USER_PRIVATE"})
  message.content_parts.push({type: "image", media_type: "image/jpeg", payload_ref: "IMAGE_PRIVATE"})
  message.content_parts.push(Object.assign({type: "text" as const, text: "HIDDEN_PRIVATE"}, {visibility: "internal"}))
  const out = Object.assign(output(), {tool_payload: "OUTPUT_PRIVATE"})
  const source = mergeLiveConversation(null, "s", [message], [out])
  Object.assign(source, {secret: "DATA_PRIVATE"});Object.assign(source.turns[0], {secret: "TURN_PRIVATE"})
  Object.assign(source.turns[0].replies[0], {secret: "REPLY_PRIVATE"});Object.assign(source.turns[0].total, {secret: "METRIC_PRIVATE"})
  const json = JSON.stringify(mergeLiveConversation(source, "s", [message], [out]))
  expect(json).not.toContain("PRIVATE")
  expect(mergeLiveConversation(null, "s", [Object.assign(user(), {visibility: "internal"})], [out]).turns).toHaveLength(0)
  expect(mergeLiveConversation(null, "s", [user()], [Object.assign(output(), {visibility: "internal"})]).turns[0].replies).toHaveLength(0)
})
test("highest output sequence wins without concatenating already accumulated snapshots", () => {
  const merged = mergeLiveConversation(null, "s", [user()], [{...output(), sequence: 3, text: "完整文本"}, {...output(), sequence: 1, text: "旧"}])
  expect(merged.turns[0].replies[0].text).toBe("完整文本")
  const failed = mergeLiveConversation(null, "s", [user()], [{...output(), phase: "failed"}])
  expect(failed.turns[0].status).toBe("failed");expect(failed.turns[0].total.milliseconds).toBeNull()
})
