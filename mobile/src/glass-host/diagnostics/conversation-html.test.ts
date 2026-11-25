import {expect, test} from "bun:test"
import {runInNewContext} from "node:vm"
import {parseNativeCodeGuardians} from "./conversation-data"
import type {ConversationGuardian, ConversationTurn, Metric} from "./conversation-data"
import type {RealityTimingRow} from "./reality-timing"
import {buildConversationHtml, encodeConversationPage, parseConversationAction, type ConversationPageInput, type ConversationAction} from "./conversation-html"

const metric = (milliseconds: number | null): Metric => ({milliseconds, basis: "test_evidence", missingReason: milliseconds === null ? "missing_evidence" : null})
function turn(id: string, text: string, duration = 3200): ConversationTurn {
  return {id, text, at: "2026-10-22T00:00:00Z", replies: [{id: `o-${id}`, runId: `r-${id}`, text: `公开回复-${id}`, firstTextAt: null}],
    status: "answered", total: metric(duration), asrSource: "cloud", guardianLoad: {enabled: false, conditions: 0}, missing: [],
    stages: {activitySnapshot: metric(null), sentenceBuffer: metric(null), asr: metric(500), submission: metric(100), serverAdmission: metric(30), dispatchToFirstText: metric(1500), serverFirstText: metric(1530), voice: metric(300)}}
}
function fixture(): ConversationPageInput {
  return {view: "chat", sessions: [{id: "s1", title: "当前会话", kind: "chat"}, {id: "s2", title: "另一个会话", kind: "chat"}],
    selectedSessionId: "s1", conversation: {sessionId: "s1", turns: [turn("one", "第一个问题"), turn("two", "第二个问题")], guardians: [], warnings: []},
    guardians: [], accountScope: "account-a", live: true, loading: false, error: null}
}
const realityRow = (overrides: Partial<RealityTimingRow> = {}): RealityTimingRow => ({id: "call-one", experience: "无声接收器",
  eventKind: "wake", segmentId: "segment-one", segmentEventType: "segment.opened", subscriptionId: "watch", version: 1, frameId: "frame-one", status: "received", inputToReceiptMs: 1700,
  inputToDispatchMs: 1400, dispatchUncertaintyMs: 60, nodeProcessingMs: 900, missing: [], ...overrides})
type Node = {dataset: Record<string, string>; open: boolean; value: string; onclick?: () => void; onchange?: () => void; ontoggle?: () => void}
function mount(input = fixture()) {
  const html = buildConversationHtml(input), scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  expect(scripts).toHaveLength(1)
  const nodes = new Map<string, Node>(), bridge: unknown[] = []
  const root = {innerHTML: "", querySelectorAll(selector: string) {
    const attr = selector.slice(1, -1)
    return [...this.innerHTML.matchAll(new RegExp(attr + '="([^"]+)"', "g"))].map(match => {
      const node: Node = {dataset: {[attr.replace(/^data-/, "")]: match[1]}, open: false, value: ""}
      nodes.set(selector + ":" + match[1], node);return node
    })
  }, querySelector(selector: string) {
    if (!this.innerHTML.includes('id="' + selector.slice(1) + '"')) return null
    const node: Node = {dataset: {}, open: false, value: ""};nodes.set(selector, node);return node
  }}
  const browserWindow = {ReactNativeWebView: {postMessage: (message: string) => bridge.push(JSON.parse(message))}} as unknown as {
    ReactNativeWebView: {postMessage: (message: string) => void}; __AIOS_CONVERSATION_UPDATE__: (data: unknown) => void}
  const scrollingElement = {scrollTop: 20, scrollHeight: 1000, clientHeight: 400}
  runInNewContext(scripts[0][1], {document: {getElementById: () => root, scrollingElement}, window: browserWindow})
  return {html, root, nodes, bridge, scrollingElement, update: (next: ConversationPageInput) => browserWindow.__AIOS_CONVERSATION_UPDATE__(JSON.parse(encodeConversationPage(next)))}
}

test("renders every question and public response in conversation order, including slow successes", () => {
  const input = fixture();input.conversation!.turns.push(turn("slow", "慢问题", 30000))
  const {root} = mount(input)
  for (const text of ["第一个问题", "第二个问题", "慢问题", "公开回复-one", "公开回复-two", "公开回复-slow"]) expect(root.innerHTML).toContain(text)
  expect(root.innerHTML.indexOf("第一个问题")).toBeLessThan(root.innerHTML.indexOf("第二个问题"))
  expect(root.innerHTML).toContain("30.00 秒")
  expect([...root.innerHTML.matchAll(/class="turn"/g)]).toHaveLength(3)
})

test("Reality calls render independently without a session, output or playback and keep timing boundaries", () => {
  const input = fixture();input.view = "guardian";input.sessions = [];input.conversation = null
  input.reality = [realityRow()]
  const {root} = mount(input)
  for (const label of ["Reality Runtime 调用", "输入 → Runtime 发出调用", "估算 1.40 秒 ± 0.06 秒",
    "输入 → 手机收到调用", "1.70 秒", "Node 接收输入 → 发出调用", "0.90 秒", "手机已收到调用",
    "仅统计本次 App 进程当前保留的记录", "不是物体首次实际出现", "不包含 Experience 执行或播报"]) expect(root.innerHTML).toContain(label)
  expect(root.innerHTML).not.toContain("调用失败")
  expect(root.innerHTML).not.toContain("提醒内容未记录")
  expect(root.innerHTML).not.toContain("播报用时未记录")
  expect(root.innerHTML).not.toContain("暂未收到可关联的守护提醒")
})

test("Reality missing uncertainty stays unmeasured and missing values are not zero or fabricated totals", () => {
  const input = fixture();input.view = "guardian"
  input.reality = [realityRow({inputToDispatchMs: 1000, dispatchUncertaintyMs: null,
    inputToReceiptMs: null, nodeProcessingMs: null, missing: ["clock_unmapped"]})]
  const {root} = mount(input)
  expect(root.innerHTML.match(/<em>未测<\/em>/g)).toHaveLength(3)
  expect(root.innerHTML).toContain("手机与云端时钟尚未对齐")
  expect(root.innerHTML).toContain("唤醒调用用时未测")
  expect(root.innerHTML).toContain("clock_unmapped")
  expect(root.innerHTML).not.toContain("1.00 秒")
  expect(root.innerHTML).not.toContain("0.00 秒")
})

test("server dispatch diagnostics do not claim phone Experience receipt or failure", () => {
  const input = fixture();input.view = "guardian"
  input.reality = [realityRow({status: "dispatched", inputToReceiptMs: null})]
  const {root, update} = mount(input)
  expect(root.innerHTML).toContain("Runtime 已发出调用")
  expect(root.innerHTML).toContain("未测（尚无手机调用收件记录）")
  expect(root.innerHTML).toContain("估算 1.40 秒 ± 0.06 秒")
  expect(root.innerHTML).not.toContain("手机已收到调用")
  expect(root.innerHTML).not.toContain("调用失败")
  update({...input, reality: [realityRow()]})
  expect(root.innerHTML).toContain("手机已收到调用")
  expect(root.innerHTML).toContain("1.70 秒")
  expect(root.innerHTML).not.toContain("尚无手机调用收件记录")
})

test("Reality cards precede old guardian cards, escape all inserted fields and drop unknown fields", () => {
  const input = fixture();input.view = "guardian"
  const attack = '</script><img src=x onerror="alert(1)">'
  const row = realityRow({id: attack, experience: attack, subscriptionId: attack, frameId: attack, missing: [attack]})
  Object.assign(row, {jpeg: "PRIVATE_IMAGE", private_payload: "PRIVATE_TRACE"})
  input.reality = [row]
  input.guardians = [{sessionId: "old", title: "旧守护", data: null, code: [{id: "old-code", durationMs: 2000, hasFrame: true, hasPlayback: true}]}]
  const {root, html} = mount(input)
  expect(root.innerHTML.indexOf("Reality Runtime 调用")).toBeLessThan(root.innerHTML.indexOf("旧守护"))
  expect(root.innerHTML).toContain("&lt;/script&gt;&lt;img")
  expect(root.innerHTML).not.toContain("<img")
  expect(html.match(/<\/script>/g)).toHaveLength(1)
  expect(html).not.toContain("PRIVATE_IMAGE")
  expect(html).not.toContain("PRIVATE_TRACE")
})

test("Reality refresh replaces records and clears prior account calls", () => {
  const input = fixture();input.view = "guardian";input.reality = [realityRow()]
  const {root, update} = mount(input)
  update({...input, reality: [realityRow({id: "call-two", status: "failed"})]})
  expect(root.innerHTML).toContain("call-two")
  expect(root.innerHTML).not.toContain("call-one")
  expect(root.innerHTML).toContain("输入交付异常 1 条")
  expect(root.innerHTML).not.toContain('class="guardian-card reality-card"')
  update({...input, accountScope: "account-b", reality: []})
  expect(root.innerHTML).not.toContain("call-two")
  expect(root.innerHTML).not.toContain("无声接收器")
})

test("missing total stays unrecorded while independent measured stages remain visible", () => {
  const input = fixture(), t = input.conversation!.turns[0]
  t.total = metric(null);t.stages.asr = metric(null)
  input.conversation!.turns = [t]
  const {root} = mount(input)
  expect(root.innerHTML).toContain("播报用时未记录")
  expect(root.innerHTML).toContain('<div class="total"><strong>—</strong>')
  expect(root.innerHTML).toContain("1.50 秒")
  expect(root.innerHTML).toContain("未记录</em>")
  expect(root.innerHTML).not.toContain("0.00 秒")
  expect(root.innerHTML).not.toContain("1.93 秒")
  expect(root.innerHTML).toContain("各段可能重叠，不相加凑总时长")
})

test("public projection strips unknown private fields and safely escapes script and markup", () => {
  const input = fixture(), attack = '</script><img src=x onerror="alert(1)">\u2028\u2029&'
  input.conversation!.turns[0].text = attack
  input.sessions[0].title = "<b>恶意标题</b>"
  Object.assign(input, {private_payload: "ROOT_PRIVATE"})
  Object.assign(input.conversation!, {raw_events: "CONVERSATION_PRIVATE"})
  Object.assign(input.conversation!.turns[0], {reasoning: "TURN_PRIVATE"})
  Object.assign(input.conversation!.turns[0].replies[0], {tool_payload: "REPLY_PRIVATE"})
  Object.assign(input.conversation!.turns[0].total, {private_payload: "METRIC_PRIVATE"})
  Object.assign(input.sessions[0], {auth_token: "SESSION_PRIVATE"})
  const {html, root} = mount(input)
  for (const secret of ["ROOT_PRIVATE", "CONVERSATION_PRIVATE", "TURN_PRIVATE", "REPLY_PRIVATE", "METRIC_PRIVATE", "SESSION_PRIVATE"]) expect(html).not.toContain(secret)
  expect([...html.matchAll(/<\/script>/g)]).toHaveLength(1)
  expect(root.innerHTML).toContain("&lt;/script&gt;&lt;img")
  expect(root.innerHTML).toContain("&lt;b&gt;恶意标题&lt;/b&gt;")
  expect(html).toContain("connect-src 'none'")
  expect(html).not.toMatch(/<iframe|<script src|<link/)
})

test("tab, session, refresh and live controls emit only accepted bridge actions", () => {
  const {nodes, bridge} = mount()
  nodes.get("[data-view]:guardian")!.onclick!()
  nodes.get("[data-view]:chat")!.onclick!()
  const select = nodes.get("#sessions")!;select.value = "1";select.onchange!()
  nodes.get("[data-act]:refresh")!.onclick!();nodes.get("[data-act]:live")!.onclick!()
  expect(bridge).toEqual([{type: "view", view: "guardian"}, {type: "view", view: "chat"}, {type: "session", sessionId: "s2"}, {type: "refresh"}, {type: "live"}])
  for (const action of bridge) expect(parseConversationAction(JSON.stringify(action))).toEqual(action as ConversationAction)
  select.value = "999";select.onchange!();expect(bridge).toHaveLength(5)
  for (const raw of ['null', '[]', 'not json', '{"type":"delete"}', '{"type":"view","view":"admin"}', '{"type":"session","sessionId":"../secret"}', 'x'.repeat(1001)]) expect(parseConversationAction(raw)).toBeNull()
  expect(parseConversationAction('{"type":"refresh","url":"https://evil.example","token":"secret"}')).toEqual({type: "refresh"})
})

test("shared guardian outputs display once while code reminders clearly mark missing content", () => {
  const input = fixture();input.view = "guardian"
  const g: ConversationGuardian = {id: "trace-a", runIds: ["r"], outputIds: ["o"], replies: [{id: "o", runId: "r", text: "记得吃药", firstTextAt: null}],
    total: metric(2400), hasFrame: true, hasConfirmation: true, hasPlayback: true, missing: []}
  input.guardians = [{sessionId: "gs", title: "药盒守护", data: {sessionId: "gs", turns: [], warnings: [], guardians: [g, {...g, id: "trace-b"}]},
    code: [{id: "code1", durationMs: null, hasFrame: true, hasPlayback: false}]}]
  const {root} = mount(input)
  expect([...root.innerHTML.matchAll(/记得吃药/g)]).toHaveLength(1)
  expect([...root.innerHTML.matchAll(/class="guardian-card"/g)]).toHaveLength(2)
  expect(root.innerHTML).toContain("代码守护提醒")
  expect(root.innerHTML).toContain("提醒内容未记录")
  expect(root.innerHTML).toContain("完整提醒内容和确认准备阶段暂未记录")
  expect(root.innerHTML).toContain("播报用时未记录")
})

test("incremental refresh keeps expanded timing and scroll position, account change clears expansion", () => {
  const {nodes, root, update, scrollingElement, bridge} = mount()
  const details = nodes.get("[data-expand]:turn:one")!;details.open = true;details.ontoggle!()
  const next = fixture();next.conversation!.turns.push(turn("three", "新增问题"));update(next)
  expect(root.innerHTML).toContain('data-expand="turn:one" open')
  expect(root.innerHTML).toContain("新增问题")
  expect(scrollingElement.scrollTop).toBe(20)
  expect(bridge).toHaveLength(0)
  next.accountScope = "account-b";next.conversation!.turns[0].text = "新账号输入";update(next)
  expect(root.innerHTML).not.toContain('data-expand="turn:one" open')
  expect(root.innerHTML).not.toContain("第一个问题")
  expect(root.innerHTML).toContain("新账号输入")
})

test("empty and failed responses preserve visible state without fabricating replies", () => {
  const input = fixture();input.conversation!.turns[0].status = "failed";input.conversation!.turns[0].replies = []
  input.error = "读取 <失败>";input.live = false
  const {root, update} = mount(input)
  expect(root.innerHTML).toContain("这次回复未完成")
  expect(root.innerHTML).toContain("读取 &lt;失败&gt;")
  expect(root.innerHTML).toContain("更新已暂停")
  update({...fixture(), conversation: null})
  expect(root.innerHTML).toContain("还没有对话记录")
  expect(root.innerHTML).not.toContain("第一个问题")
})

test("guardian stages appear inside existing reminder card with independent values and measurement limits", () => {
  const base = {clock: "android_elapsed_realtime_ms", clockId: "boot1", session_id: "code:pills", run_id: "code:o1", output_id: "o1", isAck: false}
  const rows = [{...base, event: "target_frame_timing", trace_id: "frame1", monotonicMs: 1000, frameCallbackMonotonicMs: 1000,
    frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture"},
    {...base, event: "speech_preparation_started", monotonicMs: 2000},
    {...base, event: "speech_preparation_completed", monotonicMs: 6000},
    {...base, event: "selected_audio_progress", monotonicMs: 7050, selectedAudioProgressMonotonicMs: 7000, speechRequestStartedMonotonicMs: 6500}]
  const input = fixture();input.view = "guardian"
  input.guardians = [{sessionId: "code:pills", title: "代码药盒", data: parseNativeCodeGuardians(JSON.stringify(rows), "code:pills", ["code:o1"])}]
  const {root} = mount(input)
  expect(root.innerHTML).toContain("6.00 秒")
  expect(root.innerHTML).toContain("手机准备声音")
  expect(root.innerHTML).toContain("4.00 秒")
  expect(root.innerHTML).toContain("启动播放器至检测到播放")
  expect(root.innerHTML).toContain("0.50 秒")
  expect(root.innerHTML).toContain("确认未记录")
  expect(root.innerHTML).toContain("非传感器曝光时间")
  expect(root.innerHTML).toContain("不是耳边出声实测")
  expect(root.innerHTML).not.toContain("0.00 秒")
  expect(root.innerHTML).toContain("各段可能重叠，不能相加凑总时长")
})


test("Reality uses guardian visual language with a named Experience and dispatch as the primary badge", () => {
  const input = fixture();input.view = "guardian"
  input.sessions = [...input.sessions, {id: "code:nongfu", title: "农夫山泉喝水提醒", kind: "guardian"}]
  input.reality = [realityRow({experience: "nongfu"})]
  const {root, nodes, update} = mount(input)
  for (const text of ['class="assistant"', 'class="avatar">实', 'class="evidence"',
    'class="elapsed "', '<strong>1.40 秒</strong>后发出唤醒调用（估算 ± 0.06 秒）',
    '<div class="name">农夫山泉喝水提醒</div>', '时间花在哪里', '各项不相加']) expect(root.innerHTML).toContain(text)
  expect(root.innerHTML).not.toContain('后开始播报')
  const disclosure = nodes.get('[data-expand]:reality:call-one')!
  disclosure.open = true;disclosure.ontoggle!();update(input)
  expect(root.innerHTML).toContain('data-expand="reality:call-one" open')
})

test("input failures stay folded below real calls, never masquerade as wake timing", () => {
  const input = fixture();input.view = "guardian"
  input.reality = [realityRow({id: "failed-input", status: "failed", missing: ["input_delivery_failed"]}), realityRow()]
  const {root} = mount(input)
  expect(root.innerHTML.match(/class="guardian-card reality-card"/g)).toHaveLength(1)
  expect(root.innerHTML.indexOf('call-one')).toBeLessThan(root.innerHTML.indexOf('输入交付异常 1 条'))
  expect(root.innerHTML).toContain('画面未成功交付')
  expect(root.innerHTML).toContain('data-expand="reality-input-errors" >')
  expect(root.innerHTML).not.toContain('data-expand="reality:failed-input"')
})

test("Reality has an explicit empty state even alongside old guardian records", () => {
  const input = fixture();input.view = "guardian";input.reality = []
  input.guardians = [{sessionId: "old", title: "药盒提醒", data: null, code: [{id: "old-code", durationMs: 4000, hasFrame: true, hasPlayback: true}]}]
  const {root} = mount(input)
  expect(root.innerHTML).toContain('暂未记录 Reality 唤醒调用')
  expect(root.innerHTML).toContain('重启 App 后旧记录不会保留')
  expect(root.innerHTML).toContain('药盒提醒')
  expect(root.innerHTML).toContain('4.00 秒')
})


test("Reality separates wake, segment events and unknown legacy rows; only wakes contribute latency", () => {
 const input=fixture();input.view="guardian";input.reality=[
  realityRow(),
  realityRow({id:"segment-update",eventKind:"segment_event",segmentEventType:"segment.event",inputToDispatchMs:9000}),
  realityRow({id:"old",eventKind:"unknown",segmentId:null,segmentEventType:null,inputToDispatchMs:30000}),
 ]
 const {root}=mount(input)
 expect(root.innerHTML).toContain("真正唤醒 1 次 · 段内事件 1 条 · 类型未确认 1 条")
 expect(root.innerHTML).toContain("唤醒调用中位用时：1.40 秒")
 expect(root.innerHTML).toContain("已交付当前观察段，不重复唤醒")
 expect(root.innerHTML).toContain("交付类型未确认，不计入唤醒统计")
 expect(root.innerHTML).toContain("观察段：segment-one")
 expect(root.innerHTML.match(/已发出 Experience 唤醒调用/g)).toHaveLength(1)
 expect(root.innerHTML).toContain("9.00 秒</strong>后交付段内事件")
})

test("Reality legacy rows without classification cannot claim wakes", () => {
 const input=fixture();input.view="guardian";input.reality=[realityRow()]
 delete (input.reality[0] as Partial<RealityTimingRow>).eventKind
 const {root}=mount(input)
 expect(root.innerHTML).toContain("真正唤醒 0 次 · 段内事件 0 条 · 类型未确认 1 条")
 expect(root.innerHTML).toContain("唤醒调用中位用时：未测")
 expect(root.innerHTML).not.toContain("已发出 Experience 唤醒调用")
})

test("audio Reality shows window end, raw chunk bounds and segment events without pretending a frame",()=>{
 const input=fixture();input.view="guardian";input.reality=[realityRow({inputKind:"audio",frameId:"audio-1",audioStartMs:900,audioEndMs:1000,anchorKind:"observation_window_end"}),realityRow({id:"inside",inputKind:"audio",eventKind:"segment_event",inputToDispatchMs:9000})]
 const {root}=mount(input)
 for(const text of ["声音订阅", "声音观察窗结束 → Runtime 发出调用", "声音观察窗结束 → 手机收到调用", "已记录声音块编号", "锚点声音块：900 → 1000", "真正唤醒 1 次 · 段内事件 1 条", "1.40 秒（1 条有计时的真正唤醒"]) expect(root.innerHTML).toContain(text)
 expect(root.innerHTML).not.toContain("已记录依据帧编号")
})

test("sampled audio timing labels mapping bounds and never averages the old receive baseline with it",()=>{
 const input=fixture();input.view="guardian";input.reality=[
  realityRow({id:"sampled",inputKind:"audio",anchorBasis:"audio_record_sample_position",anchorLowerMs:1000,anchorUpperMs:1020,audioStartMs:500,audioEndMs:1000,receiptUncertaintyMs:10}),
  realityRow({id:"old-audio",inputKind:"audio",anchorBasis:"phone_receive_estimate"}),
 ]
 const {root}=mount(input)
 for(const text of ["音频采样观察窗结束", "AudioRecord 样本时间映射", "1000 → 1020", "含映射误差，非精确词尾", "JS 收音窗估计（旧口径）", "口径不同，不合并统计"]) expect(root.innerHTML).toContain(text)
})
