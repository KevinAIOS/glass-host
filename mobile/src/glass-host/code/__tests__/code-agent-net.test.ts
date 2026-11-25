import {describe, expect, it} from "bun:test"
import type {CodeEvent} from "../types"
import {exampleConfig, SLUG} from "./fake-hub"
import {harness} from "./harness"

const base = `/api/v1/phone/perception/experiences/${SLUG}/code`
const noop = {onUnmount() {}, onSignal() {}, onButton() {}, onTimer() {}}
const toolEvent = (id: string, deadline: number): CodeEvent => ({event_id: id, type: "tool", seq: 2, at_ms: 1, runtime: "phone", installation: "0.6.0",
  data: {call_id: `call_${id}`, tool: "start_pot_step", args: {pot_id: "p1"}, activity_id: null, session_id: "ses_code", deadline_ms: deadline}})

describe("agent bridge on the phone", () => {
  it("ask goes through the Host with the phone account; the App only sends the prompt; photo attachments are uploaded first", async () => {
    const answers: unknown[] = []
    const h = harness({...noop, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {
      answers.push(await s.agent.ask("这是什么菜？", {attach: ["pho_1"], schema: {type: "object"}, request_id: "r1", timeout_ms: 20_000}))
    }})
    h.mount()
    await h.clock.advance(10)
    expect(answers).toEqual([{text: "answer to 这是什么菜？", run_id: "run_ask", usage: {input_tokens: 1, output_tokens: 1}}])
    expect(h.hub.of(`${base}/agent/ask`, "POST")[0].body).toEqual({mount_id: "mount_1", prompt: "这是什么菜？", attach: ["img_1"], schema: {type: "object"}, request_id: "r1", timeout_ms: 20_000})
  })
  it("while a handler waits on ask, the agent's own tool call runs nested; asking again from that tool is AGENT_REENTRANT", async () => {
    const order: string[] = []
    let finishAsk!: (v: unknown) => void
    const h = harness({...noop, onMount: async (_ev, s) => {
      order.push("ask:start")
      await s.agent.ask("帮我开始一号锅")
      order.push("ask:end")
    }, tools: {start_pot_step: async (_args, _call, s) => {
      order.push("tool")
      try {await s.agent.ask("again")} catch (error) {order.push((error as {code: string}).code)}
      return {ok: true}
    }}})
    h.hub.override = (path) => path.endsWith("/agent/ask") && !finishAsk ? new Promise(resolve => {finishAsk = resolve}) : undefined
    h.mount()
    await h.clock.advance(10)
    h.host.hubCodeEvent(SLUG, toolEvent("cev_t1", h.clock.t + 3000))
    await h.clock.advance(10)
    expect(order).toEqual(["ask:start", "tool", "AGENT_REENTRANT"])
    expect(h.hub.toolResults).toEqual([{mount_id: "mount_1", call_id: "call_cev_t1", ok: true, result: {ok: true}}])
    finishAsk({text: "好了", run_id: "r", usage: {input_tokens: 1, output_tokens: 1}})
    await h.clock.advance(10)
    expect(order).toEqual(["ask:start", "tool", "AGENT_REENTRANT", "ask:end"])
    expect(h.app.restarts).toBe(0)
  })
  it("agent.start/send/stop need agent.start declared", async () => {
    const results: unknown[] = []
    const h = harness({...noop, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {
      try {await s.agent.start({reason: "锅开了"})} catch (error) {results.push((error as {code: string}).code)}
    }})
    h.mount()
    await h.clock.advance(10)
    expect(results).toEqual(["CAPABILITY_NOT_DECLARED"])
    const h2 = harness({...noop, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {results.push(await s.agent.start({reason: "锅开了", context: "一号锅"}))}},
      exampleConfig({capabilities: [...exampleConfig().capabilities, "agent.start"]}))
    h2.mount()
    await h2.clock.advance(10)
    expect(h2.hub.of(`${base}/agent/start`, "POST")[0].body).toEqual({mount_id: "mount_1", reason: "锅开了", context: "一号锅"})
  })
  it("agent.start forwards this invocation's opt-out and rejects non-boolean values before sending", async () => {
    const errors: unknown[] = []
    const h = harness({...noop, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {
      await s.agent.start({reason: "记录一下", accepts_user_turns: false})
      for (const accepts of ["false", 0, null]) {
        try {await s.agent.start({reason: "记录一下", accepts_user_turns: accepts as boolean})}
        catch (error) {errors.push((error as {code: string}).code)}
      }
    }}, exampleConfig({capabilities: [...exampleConfig().capabilities, "agent.start"]}))
    h.mount()
    await h.clock.advance(10)
    expect(h.hub.of(`${base}/agent/start`, "POST").map(call => call.body)).toEqual([
      {mount_id: "mount_1", reason: "记录一下", accepts_user_turns: false},
    ])
    expect(errors).toEqual(["INVALID_ARGUMENT", "INVALID_ARGUMENT", "INVALID_ARGUMENT"])
  })
  it("a tool that outlives its timeout reports CODE_TOOL_TIMEOUT and rebuilds the context", async () => {
    const h = harness({...noop, onMount() {}, tools: {start_pot_step: () => new Promise(() => {})}})
    h.mount()
    await h.clock.advance(10)
    h.host.hubCodeEvent(SLUG, toolEvent("cev_slow", h.clock.t + 60_000))
    await h.clock.advance(3100)
    expect(h.hub.toolResults).toEqual([{mount_id: "mount_1", call_id: "call_cev_slow", ok: false, error: {code: "CODE_TOOL_TIMEOUT", message: "tool handler timed out"}}])
    expect(h.app.restarts).toBe(1)
  })
})

describe("net.fetch via the Hub proxy", () => {
  it("only https hosts in network_allow reach the Hub; secrets stay as placeholders", async () => {
    const results: unknown[] = []
    const h = harness({...noop, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {
      for (const url of ["http://api.gbif.org/v1", "https://evil.test/x", "https://api.gbif.org:8443/v1"])
        try {await s.net.fetch(url)} catch (error) {results.push((error as {code: string}).code)}
      results.push(await s.net.fetch("https://shop.example.com/q?k={{secret:PRICE_API_KEY}}", {method: "post", body: "{}", timeout_ms: 5000}))
    }})
    h.mount()
    await h.clock.advance(10)
    expect(results).toEqual(["NET_SCHEME_NOT_ALLOWED", "NET_HOST_NOT_ALLOWED", "NET_SCHEME_NOT_ALLOWED", {status: 200, headers: {"content-type": "application/json"}, body: "{}", truncated: false}])
    expect(h.hub.of(`${base}/net/fetch`, "POST").map(c => c.body)).toEqual([{mount_id: "mount_1", url: "https://shop.example.com/q?k={{secret:PRICE_API_KEY}}", method: "POST", headers: {}, body: "{}", timeout_ms: 5000}])
  })
})
