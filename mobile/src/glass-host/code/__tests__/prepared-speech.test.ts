import {describe, expect, it} from "bun:test"
import {CodeRuntimeHost} from "../code-host"
import type {CodeLocalPorts, PreparedCodeSpeech} from "../code-api"
import type {CodeAudioTrace} from "../../diagnostics/guardian-trace"
import type {CodeEvent} from "../types"
import {exampleConfig, FakeClock, MemoryKv, OWNER, settle, SLUG} from "./fake-hub"

function setup(pending = false, receiptStatus?: number) {
  const errors: unknown[] = []
  const clock = new FakeClock(), calls: Array<{path: string; body: unknown}> = [], played: string[] = [], cleaned: string[] = [], prepared: string[] = []
  let resolve!: (audio: PreparedCodeSpeech) => void
  let account = "account-a"
  const stages: string[] = [], preparationTraces: Array<CodeAudioTrace | undefined> = []
  const audio = {play: async () => {played.push("play"); return "played" as const}, cleanup: async () => {cleaned.push("cleanup")}}
  const local: CodeLocalPorts = {speak: async () => {played.push("tts"); return "played"}, notify: async () => "posted",
    prepareSpeech: async (_owner, text, url, trace) => {preparationTraces.push(trace); prepared.push(url ?? text); return pending ? new Promise(r => {resolve = r}) : audio},
    speechStage: (_trace, stage) => {stages.push(stage)}}
  const host = new CodeRuntimeHost({clock, kv: new MemoryKv(), local, userId: () => account,
    request: async (path, _method, body) => {calls.push({path, body}); if (receiptStatus && path.includes("/preparations/")) throw {status: receiptStatus}; return {}},
    app: {ensure: async () => {throw new Error("must not launch")}, restart: async () => {}, deliver: () => false}, unmount: async () => {}, report: error => {errors.push(error)}})
  host.register(OWNER, SLUG, exampleConfig())
  let seq = 0
  const event = (data: Record<string, unknown>, slug = SLUG, diagnostic?: {trace_ids: string[]}) => host.hubCodeEvent(slug, {event_id: `event-${++seq}`, type: "output", data, at_ms: clock.t, seq, installation: "v1", runtime: "phone", diagnostic} as CodeEvent)
  const prep = (extra = {}) => event({kind: "prepare_speech", preparation_ref: "private-1", text: "记得吃药", ttl_ms: 15000, ...extra})
  const play = (extra = {}) => event({kind: "play_prepared", preparation_ref: "private-1", output_ref: `output-${seq}`, text: "记得吃药", ...extra})
  return {host, local, stages, preparationTraces, clock, calls, played, cleaned, prepared, errors, prep, play, event, release: () => resolve(audio), account: (value: string) => {account = value}}
}

describe("guardian code private audio preparation", () => {
  it("binds ordinary asset preparation and confirmed waiting to exact guardian output without delaying playback", async () => {
    const h = setup()
    h.event({kind: "speak", output_ref: "ordinary", text: "提醒", audio_url: "data:audio/wav;base64,AAAA"}, SLUG, {trace_ids: ["frame1"]})
    await settle()
    expect(h.preparationTraces[0]).toEqual({sessionId: `code:${SLUG}`, runId: "code:ordinary", outputId: "ordinary", traceIds: ["frame1"]})
    h.prep(); await settle()
    h.event({kind: "play_prepared", preparation_ref: "private-1", output_ref: "commit", text: "记得吃药"}, SLUG, {trace_ids: ["frame2"]})
    await settle()
    expect(h.stages).toEqual(["prepared_commit_wait_started", "prepared_commit_wait_completed"])
    expect(h.played).toEqual(["play", "play"])
    h.prep({preparation_ref: "private-2"}); await settle()
    h.local.speechStage = () => {throw new Error("diagnostics unavailable")}
    h.event({kind: "play_prepared", preparation_ref: "private-2", output_ref: "commit2", text: "记得吃药"}, SLUG, {trace_ids: ["frame3"]})
    await settle()
    expect(h.played).toEqual(["play", "play", "play"])
  })
  it("prepares silently and only plays after a confirmed output, once", async () => {
    const h = setup()
    h.prep(); await settle()
    expect(h.prepared).toEqual(["记得吃药"])
    expect(h.played).toEqual([])
    expect(h.calls[0]).toMatchObject({path: expect.stringContaining("/preparations/private-1/receipt"), body: {state: "prepared"}})
    h.play(); await settle(); h.play(); await settle()
    expect(h.played).toEqual(["play"])
    expect(h.cleaned).toEqual(["cleanup"])
    expect(h.calls.at(-1)?.body).toMatchObject({state: "discarded"})
  })
  it("allows confirm while synthesis is still running without replaying a second request", async () => {
    const h = setup(true)
    h.prep(); h.play(); h.play(); await settle()
    expect(h.played).toEqual([])
    h.release(); await settle()
    expect(h.played).toEqual(["play"])
  })
  it("cancels while synthesis is running and never plays or publishes the result", async () => {
    const h = setup(true)
    h.prep(); h.play(); h.event({kind: "cancel_prepared", preparation_ref: "private-1"}); h.release(); await settle()
    expect(h.played).toEqual([])
    expect(h.cleaned).toEqual(["cleanup"])
    expect(h.calls.some(c => (c.body as {state: string}).state === "prepared")).toBe(false)
  })
  it("retains successful preparation when its readiness receipt returns 404 or 500", async () => {
    for (const status of [404, 500]) {
      const h = setup(false, status); h.prep(); await settle()
      expect(h.cleaned).toEqual([])
      expect(h.errors).toEqual([{status}])
      h.play(); await settle()
      expect(h.prepared).toEqual(["记得吃药"])
      expect(h.played).toEqual(["play"])
      expect(h.cleaned).toEqual(["cleanup"])
    }
  })
  it("expires locally and deletes unused audio", async () => {
    const h = setup(); h.prep({ttl_ms: 10}); await h.clock.advance(11); h.play(); await settle()
    expect(h.cleaned).toEqual(["cleanup"]); expect(h.played).toEqual([])
  })
  it("rejects different account, text, slug and refreshed installation configuration", async () => {
    for (const change of ["account", "text", "slug", "config"]) {
      const h = setup(); h.prep(); await settle()
      if (change === "account") h.account("account-b")
      if (change === "config") h.host.register(OWNER, SLUG, exampleConfig({sdk: "0.9.0"}))
      if (change === "slug") h.event({kind: "play_prepared", preparation_ref: "private-1", output_ref: "o", text: "记得吃药"}, "other")
      else h.play(change === "text" ? {text: "different"} : {})
      await settle(); expect(h.played).toEqual([])
    }
  })
  it("cleans when disabled or Hub epoch changes", async () => {
    for (const action of ["forget", "epoch"]) {
      const h = setup(); h.prep(); await settle()
      if (action === "forget") h.host.forget(OWNER)
      else h.host.epochChanged()
      await settle(); h.play(); await settle()
      expect(h.cleaned).toEqual(["cleanup"]); expect(h.played).toEqual([])
    }
  })
  it("uses developer audio both speculatively and on the ordinary confirmed output path", async () => {
    const h = setup(); const audio_url = "data:audio/wav;base64,AAAA"
    h.prep({audio_url}); await settle(); h.play(); await settle()
    h.event({kind: "speak", audio_url, text: "记得吃药", output_ref: "ordinary"}); await settle()
    expect(h.prepared).toEqual([audio_url, audio_url]); expect(h.played).toEqual(["play", "play"])
  })
  it("prepares server-only output without a phone bundle and clears it when disabled", async () => {
    const h = setup()
    h.host.forget(OWNER)
    h.host.reconcileServerOutputs([{slug: SLUG, config: exampleConfig({phone: undefined, server: {handlers: ["segment"]}})}])
    h.prep(); await settle()
    expect(h.prepared).toEqual(["记得吃药"])
    expect(h.played).toEqual([])
    h.host.reconcileServerOutputs([])
    h.play(); await settle()
    expect(h.cleaned).toEqual(["cleanup"])
    expect(h.played).toEqual([])
  })
  it("plays a confirmed server-only output once without launching an App", async () => {
    const h = setup()
    h.host.forget(OWNER)
    h.host.reconcileServerOutputs([{slug: SLUG, config: exampleConfig({phone: undefined, server: {handlers: ["segment"]}})}])
    h.prep(); await settle(); h.play(); await settle()
    expect(h.played).toEqual(["play"])
  })
  it("does not prepare for an uninstalled or undeclared Experience", async () => {
    const h = setup(); h.host.forget(OWNER); h.prep(); await settle(); expect(h.prepared).toEqual([])
    h.host.register(OWNER, SLUG, exampleConfig({capabilities: []})); h.prep(); await settle(); expect(h.prepared).toEqual([])
  })
})
