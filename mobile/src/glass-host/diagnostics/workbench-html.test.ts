import {describe, expect, test} from "bun:test"
import {runInNewContext} from "node:vm"

import {buildWorkbenchHtml, encodeWorkbenchData, type WorkbenchHtmlInput} from "./workbench-html"
import type {TraceRun} from "./realtime-trace"

const fixture = (): WorkbenchHtmlInput => ({
  sessions: [{id: "s1", title: "厨房提醒"}, {id: "s2", title: "下一会话"}], selectedSessionId: "s1",
  connection: "connected", live: true, messages: [{role: "user", text: "帮我看看水开了没有", runId: "r1"}],
  traces: [{key: "key1", runId: "r1", sessionId: "s1", status: "completed", models: ["model-a"],
    firstBodyServerMs: 480, firstBodyBudgetMs: null, firstBodyBudget: "unknown", firstBodyAt: {clock: "server", at: 1480}, firstAckAt: null,
    audio: {status: "unrecorded", firstAck: null, firstBody: null},
    evidence: {complete: false, missing: ["physical_body_audio"], warnings: []},
    phases: [{id: "invocation:i1", kind: "model", lane: "i1", status: "completed",
      start: {clock: "server", at: 1000}, end: {clock: "server", at: 1700}, durationMs: 700,
      budgetMs: null, budget: "unknown", reused: null, overlap: null},
    {id: "audio1", kind: "audio", lane: "body", status: "running", start: {clock: "android_monotonic", at: 55, pid: 1, generation: 1},
      end: null, durationMs: null, budgetMs: null, budget: "unknown", reused: null, overlap: null}],
    events: [{id: "e1", type: "model.completed", at: {clock: "server", at: 1700}, sequence: 2,
      invocationId: "i1", jobId: null, summary: {model: "model-a", failure_code: "provider_timeout"}}],
  }],
})

function mount(input = fixture()) {
  const html = buildWorkbenchHtml(input)
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  const bridge: Record<string, unknown>[] = []
  const nodes = new Map<string, any>()
  const root = {
    innerHTML: "",
    querySelectorAll(selector: string) {
      const attr = selector.slice(1, -1)
      return [...this.innerHTML.matchAll(new RegExp(attr + '="([^"]+)"', "g"))].map(match => {
        const key = selector + ":" + match[1]
        const node = {dataset: {[attr.replace(/^data-/, "")]: match[1]}, onclick: null}
        nodes.set(key, node)
        return node
      })
    },
    querySelector(selector: string) {
      if (!this.innerHTML.includes('id="' + selector.slice(1) + '"')) return null
      const node = {value: "", onchange: null}
      nodes.set(selector, node)
      return node
    },
  }
  const browserWindow: any = {ReactNativeWebView: {postMessage: (message: string) => bridge.push(JSON.parse(message))}}
  runInNewContext(scripts[0][1], {document: {getElementById: () => root}, window: browserWindow})
  return {root, nodes, bridge, html, update: (next: WorkbenchHtmlInput) => browserWindow.__AIOS_REALTIME_UPDATE__(JSON.parse(encodeWorkbenchData(next)))}
}

describe("offline realtime workbench", () => {
  test("keeps clocks independent and physical playback separate from completion", () => {
    const {root} = mount()
    expect(root.innerHTML).toContain("480 ms")
    expect(root.innerHTML).toContain("端到端 · 手机正文播放</label><strong>未记录")
    expect(root.innerHTML).toContain("Android 单调时钟")
    expect(root.innerHTML).toContain("服务端时钟")
    expect(root.innerHTML).toContain("数据尚不完整")
    expect(root.innerHTML).toContain("帮我看看水开了没有")
    expect(root.innerHTML).toContain("边界缺失")
  })

  test("serializes only safe contract and escapes script terminators and rendered text", () => {
    const input = fixture()
    input.messages = [{role: "user", text: '</script><img src=x onerror="alert(1)">\u2028'}]
    input.sessions = [{id: "s1", title: "<b>会话</b>"}]
    const event = input.traces[0].events[0] as any
    event.private_payload = {secret: "PRIVATE_CANARY"}
    event.summary.reasoning = "THOUGHT_CANARY"
    const {html, root} = mount(input)
    expect([...html.matchAll(/<script>/g)]).toHaveLength(1)
    expect([...html.matchAll(/<\/script>/g)]).toHaveLength(1)
    expect(html).not.toContain("PRIVATE_CANARY")
    expect(html).not.toContain("THOUGHT_CANARY")
    expect(root.innerHTML).toContain("&lt;/script&gt;&lt;img")
    expect(root.innerHTML).toContain("&lt;b&gt;会话&lt;/b&gt;")
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain("default-src 'none'")
    expect(html).not.toMatch(/<link|<iframe|<script src/)
  })

  test("phase and event selection show boundaries, invocation, failure and local budget", () => {
    const {nodes, root, bridge} = mount()
    nodes.get("[data-phase]:0").onclick()
    expect(root.innerHTML).toContain('data-mobile="detail"')
    expect(root.innerHTML).toContain("invocation:i1")
    nodes.get("#budget").value = "600"
    nodes.get("#budget").onchange()
    expect(root.innerHTML).toContain("超出预算 100 ms")
    nodes.get("[data-event]:0").onclick()
    expect(root.innerHTML).toContain("调用编号</dt><dd>i1")
    expect(root.innerHTML).toContain("provider_timeout")
    expect(bridge).toHaveLength(0)
  })

  test("session switch clears selected run and detail and emits only allowed bridge actions", () => {
    const data = fixture()
    data.messages = [...data.messages, {role: "assistant", text: "仅原会话的聊天"}]
    const {nodes, root, bridge} = mount(data)
    nodes.get("[data-event]:0").onclick()
    nodes.get("[data-session]:1").onclick()
    expect(root.innerHTML).toContain("下一会话")
    expect(root.innerHTML).not.toContain("Run · r1")
    expect(root.innerHTML).not.toContain("仅原会话的聊天")
    expect(root.innerHTML).not.toContain("调用编号</dt><dd>i1")
    nodes.get("[data-act]:live").onclick()
    nodes.get("[data-act]:refresh").onclick()
    expect(bridge).toEqual([{type: "select-session", sessionId: "s2"}, {type: "toggle-live"}, {type: "refresh"}])
  })

  test("run selection clears details, preserves messages, supports null and empty datasets", () => {
    const data = fixture()
    data.traces = [...data.traces, {...data.traces[0], key: "key2", runId: "r2"} as TraceRun]
    data.selectedRunId = "r1"
    const {nodes, root, bridge} = mount(data)
    nodes.get("#run-select").value = "1"
    nodes.get("#run-select").onchange()
    expect(bridge).toEqual([{type: "select-run", runId: "r2"}])
    expect(root.innerHTML).not.toContain("帮我看看水开了没有")
    const empty = mount({sessions: [], selectedSessionId: null, traces: [], messages: [], error: "服务不可用"})
    expect(empty.root.innerHTML).toContain("暂无会话")
    expect(empty.root.innerHTML).toContain("读取失败 · 服务不可用")
    expect(empty.root.innerHTML).toContain('data-mobile="session"')
  })

  test("incremental updates preserve stable selected phase, budget, run and mobile navigation", () => {
    const data = fixture()
    const {nodes, root, update} = mount(data)
    nodes.get("[data-phase]:0").onclick()
    nodes.get("#budget").value = "600"
    nodes.get("#budget").onchange()
    const updated = fixture()
    updated.traces[0].phases = [...updated.traces[0].phases].reverse()
    updated.traces = [...updated.traces, {...updated.traces[0], key: "key2", runId: "r2"}]
    updated.messages = [...updated.messages, {role: "assistant", text: "新的公开正文", runId: "r1"}]
    update(updated)
    expect(root.innerHTML).toContain('data-mobile="detail"')
    expect(root.innerHTML).toContain('value="600"')
    expect(root.innerHTML).toContain("超出预算 100 ms")
    expect(root.innerHTML).toContain("Run · r1")
    expect(root.innerHTML).toContain("新的公开正文")
    expect(root.innerHTML).toContain('data-phase="1" class="bar model completed chosen"')
  })

  test("incremental updates clear stale details when removed, and reset session/account scoped state", () => {
    const {nodes, root, update} = mount({...fixture(), accountScope: "account-a"})
    nodes.get("[data-event]:0").onclick()
    nodes.get("#budget").value = "300"
    nodes.get("#budget").onchange()
    const changed = {...fixture(), accountScope: "account-b", messages: []}
    update(changed)
    expect(root.innerHTML).toContain('data-mobile="run"')
    expect(root.innerHTML).toContain('placeholder="未设置 · 输入毫秒" value=""')
    expect(root.innerHTML).not.toContain("帮我看看水开了没有")
    expect(root.innerHTML).not.toContain("调用编号</dt><dd>i1")
    nodes.get("[data-event]:0").onclick()
    changed.traces[0].events = []
    update(changed)
    expect(root.innerHTML).toContain('data-mobile="run"')
    const otherSession = {...changed, selectedSessionId: "s2", traces: [], messages: [{role: "user", text: "第二会话"}]}
    update(otherSession)
    expect(root.innerHTML).toContain("第二会话")
    expect(root.innerHTML).not.toContain("Run · r1")
  })

})
