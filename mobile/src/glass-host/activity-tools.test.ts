import type {RuntimeEvent} from "../../../aios/packages/runtime-client/src/index"
import {applyToolEvent, nowLine, toolPhrase, type ToolStep} from "./activity-tools"

let seq = 0
const T0 = Date.parse("2026-10-07T05:08:00Z")
const ev = (event_type: string, payload: Record<string, unknown>, atMs = 0, over: Partial<RuntimeEvent> = {}): RuntimeEvent => ({
  schema_version: "v1", sequence: ++seq, event_id: `e${seq}`, event_type, occurred_at: new Date(T0 + atMs).toISOString(),
  session_id: "s1", activity_id: null, run_id: "r", invocation_id: "inv1", correlation_id: "act", visibility: "public",
  public_payload: {activity_id: "act", call_id: "c1", ...payload}, ...over,
})
const fold = (events: RuntimeEvent[], receivedAt = T0) => events.reduce<ToolStep[]>((steps, e) => applyToolEvent(steps, e, receivedAt), [])

describe("activity tool steps (runtime words only)", () => {
  it("never shows model text: arguments and presentation summary/title are ignored", () => {
    const steps = fold([
      ev("tool.requested", {tool_name: "web_search", arguments: {query: "模型写的查询"},
        presentation: {category: "网页搜索", title: "已请求", summary: "模型写的查询", status: "submitted"}}),
    ])
    expect(steps).toHaveLength(1)
    expect(JSON.stringify(steps)).not.toContain("模型写的")
    expect(toolPhrase(steps[0])).toBe("正在查资料…")
  })
  it("running → done / failed (no codes); cancelled goes away; replays are idempotent", () => {
    const req = ev("tool.requested", {tool_name: "look"})
    const done = ev("tool.completed", {tool_name: "look", latency_ms: 1200, summary: "看到了一只猫"}, 1200)
    const steps = fold([req, ev("tool.started", {tool_name: "look"}), done, done])
    expect(steps).toEqual([expect.objectContaining({phase: "done", startedAt: T0, endedAt: T0 + 1200, activityId: "act"})])
    expect(toolPhrase(steps[0])).toBe("看过画面")
    const failed = fold([ev("tool.requested", {tool_name: "web_search", call_id: "c2"}),
      ev("tool.failed", {tool_name: "web_search", call_id: "c2", failure_code: "PROVIDER_TIMEOUT"}, 800)])
    expect(toolPhrase(failed[0])).toBe("没查到")
    expect(fold([req, ev("tool.cancelled", {tool_name: "look"})])).toEqual([])
  })
  it("skips control tools, developer events and non-tool events", () => {
    const same: ToolStep[] = []
    expect(applyToolEvent(same, ev("tool.requested", {tool_name: "become_experience", arguments: {task: "x"}}), T0)).toBe(same)
    expect(applyToolEvent(same, ev("tool.requested", {tool_name: "look"}, 0, {visibility: "developer"}), T0)).toBe(same)
    expect(applyToolEvent(same, ev("assistant.reasoning_status.updated", {label: "思考中"}), T0)).toBe(same)
  })
  it("unknown tools use the Hub's static category, else a neutral phrase", () => {
    const [cat] = fold([ev("tool.requested", {tool_name: "x_tool", presentation: {category: "实时转写"}})])
    expect(toolPhrase(cat)).toBe("正在实时转写…")
    const [plain] = fold([ev("tool.requested", {tool_name: "y_tool", presentation: {category: "工具", title: "y_tool"}})])
    expect(toolPhrase(plain)).toBe("正在处理…")
  })
  it("现在 waits 500 ms before showing a running tool and never shows quick finishes", () => {
    const running = fold([ev("tool.requested", {tool_name: "look"})])
    expect(nowLine(running, T0 + 100)).toEqual({text: null, recheckAt: T0 + 500})
    expect(nowLine(running, T0 + 600).text).toBe("正在看画面…")
    const quick = fold([ev("tool.requested", {tool_name: "web_search", call_id: "q"}), ev("tool.completed", {tool_name: "web_search", call_id: "q", latency_ms: 120}, 120)])
    expect(nowLine(quick, T0 + 5000).text).toBeNull()
    const slowThenQuick = fold([
      ev("tool.requested", {tool_name: "look", call_id: "a"}), ev("tool.completed", {tool_name: "look", call_id: "a"}, 900),
      ev("tool.requested", {tool_name: "web_search", call_id: "b"}, 1000), ev("tool.completed", {tool_name: "web_search", call_id: "b"}, 1100),
    ])
    expect(nowLine(slowThenQuick, T0 + 5000).text).toBe("看过画面")
    const quickFail = fold([ev("tool.requested", {tool_name: "web_search", call_id: "f"}), ev("tool.failed", {tool_name: "web_search", call_id: "f"}, 50)])
    expect(nowLine(quickFail, T0 + 5000).text).toBe("没查到")
  })
})
