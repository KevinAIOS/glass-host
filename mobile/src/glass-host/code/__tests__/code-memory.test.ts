import {expect, it} from "bun:test"
import {codeError} from "../code-api"
import {harness} from "./harness"
import {exampleConfig, OWNER} from "./fake-hub"
import type {Session} from "../../../../modules/miniapp/src/experience"

const handlers = {onSignal() {}, onUnmount() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})}}

it("routes own memory through mounted account transport and preserves request ids", async () => {
  const results: unknown[] = []
  const h = harness({...handlers, onMount: async (_ev, s) => {
    results.push(await s.memory.remember("用户做菜少盐", {request_id: "remember-1"}))
    results.push(await s.memory.search("做菜", {request_id: "search-1", limit: 3}))
    results.push(await s.memory.forget("忘掉少盐", {request_id: "forget-1"}))
  }}, exampleConfig({capabilities: ["memory"]}))
  h.hub.override = path => path.includes("/memory/") ? {accepted: true} : undefined
  h.mount()
  await h.clock.advance(10)
  expect(results).toEqual([{accepted: true}, {accepted: true}, {accepted: true}])
  expect(h.hub.calls.filter(c => c.path.includes("/memory/")).map(c => c.body)).toEqual([
    {mount_id: "mount_1", request_id: "remember-1", arguments: {text: "用户做菜少盐"}},
    {mount_id: "mount_1", request_id: "search-1", arguments: {question: "做菜", limit: 3}},
    {mount_id: "mount_1", request_id: "forget-1", arguments: {text: "忘掉少盐"}},
  ])
})

it("rejects undeclared memory before sending HTTP", async () => {
  let error: unknown
  const h = harness({...handlers, onMount: async (_ev, s) => {
    try {await s.memory.remember("少盐", {request_id: "write"})} catch (e) {error = e}
  }})
  h.mount(); await h.clock.advance(10)
  expect(error).toMatchObject({code: "CAPABILITY_NOT_DECLARED"})
  expect(h.hub.calls.filter(c => c.path.includes("/memory/"))).toEqual([])
})

it("waiting for memory does not consume handler CPU budget or block unrelated output", async () => {
  let release!: (value: unknown) => void
  let session!: Session
  let completed = false
  const h = harness({...handlers, onMount: async (_ev, s) => {
    session = s
    await s.memory.remember("少盐", {request_id: "slow"})
    completed = true
  }}, exampleConfig({capabilities: ["memory", "output.speak"]}))
  h.hub.override = path => path.includes("/memory/") ? new Promise(resolve => {release = resolve}) : undefined
  h.mount(); await h.clock.advance(10)
  await h.clock.advance(3000)
  expect(completed).toBe(false)
  expect(h.host.slot(OWNER)!.crashes).toEqual([])
  await session.output.speak("现在可以说话")
  expect(h.spoken).toEqual(["现在可以说话"])
  release({accepted: true}); await h.clock.advance(10)
  expect(completed).toBe(true)
})

it("preserves an uncertain memory receipt so the caller can retry the same id", () => {
  expect(codeError({status: 409, detail: "MEMORY_IN_PROGRESS"})).toMatchObject({code: "MEMORY_IN_PROGRESS", retryable: true})
  expect(codeError({status: 403, detail: "MEMORY_NOT_PERMITTED"})).toMatchObject({code: "MEMORY_NOT_PERMITTED", retryable: false})
})
