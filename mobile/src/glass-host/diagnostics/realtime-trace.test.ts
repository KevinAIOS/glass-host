import type {RuntimeEvent, RunView} from "../../../../aios/packages/runtime-client/src/index"
import {projectRealtimeTraces, traceDuration, type LocalTraceTiming} from "./realtime-trace"

const T0 = Date.parse("2026-10-21T00:00:00Z")
const event = (sequence: number, event_type: string, ms: number, public_payload: Record<string, unknown> = {}, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent => ({
  schema_version: "v1", event_id: `e${sequence}`, sequence, event_type, occurred_at: new Date(T0 + ms).toISOString(),
  session_id: "s", run_id: "r", invocation_id: "i", correlation_id: "c", visibility: "public", public_payload, ...overrides,
})
const snapshot = (status: RunView["status"]): RunView => ({run_id: "r", session_id: "s", status, text: "private input",
  media_time_ms: null, final_content: "private output", failure_code: null, model_turns: 1, tool_calls: 0, terminal_commits: 1, provider_profile_id: null})
const local = (id: string, phase: LocalTraceTiming["phase"], at: number, extra: Partial<LocalTraceTiming> = {}): LocalTraceTiming => ({
  id, phase, point: {clock: "android_monotonic", at, pid: 100, generation: 1}, sessionId: "s", runId: "r",
  stage: "playback", kind: "audio", operationId: "play1", audioRole: "body", physicalPlayback: true, ...extra,
})

describe("realtime trace evidence projection", () => {
  it("sorts and deduplicates replay, separates acknowledgement from fragmented formal body", () => {
    const events = [event(1, "run.started", 0), event(2, "model.started", 10, {model: "model-A"}),
      event(3, "assistant.user_output.delta", 50, {output_id: "o", text_delta: "我看"}),
      event(4, "assistant.user_output.delta", 70, {output_id: "o", text_delta: "一下。"}),
      event(5, "assistant.user_output.delta", 400, {output_id: "o", text_delta: "水烧开了"}), event(6, "model.completed", 450), event(7, "run.completed", 500)]
    const [run] = projectRealtimeTraces([...events].reverse().concat(events[2]), [], {budgetsMs: {first_body: 300, model: 500}})
    expect(run.events).toHaveLength(7)
    expect(run.firstAckAt?.at).toBe(T0 + 50)
    expect(run.firstBodyServerMs).toBe(400)
    expect(run.firstBodyBudget).toBe("over")
    expect(run.phases.find(p => p.kind === "model")).toMatchObject({durationMs: 440, budget: "within"})
    expect(run.audio.firstBody).toBeNull()
    expect(run.evidence.complete).toBe(false)
  })
  it("does not mistake private reasoning, status, empty deltas or started/completed output for body", () => {
    const [run] = projectRealtimeTraces([event(1, "run.started", 0), event(2, "assistant.user_output.started", 50),
      event(3, "assistant.user_output.delta", 100, {text_delta: "   "}),
      event(4, "assistant.user_output.delta", 200, {text_delta: "internal thought", channel: "reasoning"}),
      event(5, "assistant.user_output.delta", 250, {text_delta: "status", kind: "status"}),
      event(6, "assistant.user_output.delta", 300, {text_delta: "<think>private</think>"}),
      event(7, "assistant.user_output.completed", 400, {text: "answer"}), event(8, "run.completed", 500)], [])
    expect(run.firstBodyServerMs).toBeNull()
    expect(run.evidence.missing).toContain("first_body")
    expect(run.status).toBe("completed")
  })
  it("keeps failed attempts, retries and parallel model jobs in independent lanes", () => {
    const [run] = projectRealtimeTraces([event(1, "model.started", 10, {model: "A"}, {invocation_id: "attempt1"}),
      event(2, "model.job.queued", 15, {job_id: "job2"}, {invocation_id: "attempt2", visibility: "developer"}),
      event(3, "model.started", 20, {model: "B"}, {invocation_id: "attempt2"}),
      event(4, "model.failed", 100, {failure_code: "TIMEOUT"}, {invocation_id: "attempt1"}),
      event(5, "model.job.started", 120, {job_id: "job2"}, {invocation_id: "attempt2"}),
      event(6, "model.completed", 200, {}, {invocation_id: "attempt2"}),
      event(7, "model.job.completed", 210, {job_id: "job2"}, {invocation_id: "attempt2"})], [])
    expect(run.models).toEqual(["A", "B"])
    expect(run.phases.find(p => p.id === "invocation:attempt1")).toMatchObject({status: "failed", durationMs: 90})
    expect(run.phases.find(p => p.id === "invocation:attempt2")).toMatchObject({status: "completed", durationMs: 180})
    expect(run.phases.find(p => p.kind === "model_queue")).toMatchObject({durationMs: 105})
    expect(run.phases.find(p => p.id === "job:job2" && p.kind === "model")).toMatchObject({durationMs: 90})
  })
  it("shows explicit retry backoff without fabricating an execution outcome", () => {
    const [run] = projectRealtimeTraces([event(1, "model.started", 0),
      event(2, "model.retry.scheduled", 100, {retry_attempt: 1, backoff_ms: 500, failure_code: "RATE_LIMITED"}),
      event(3, "model.retry.started", 600, {retry_attempt: 1}),
      event(4, "model.failed", 800, {failure_code: "TIMEOUT"})], [])
    expect(run.phases.find(p => p.id === "retry:i:1")).toMatchObject({kind: "model_queue", status: "completed", durationMs: 500})
    expect(run.phases.find(p => p.id === "invocation:i")).toMatchObject({status: "failed", durationMs: 800})
    expect(run.events[1].summary).toMatchObject({retry_attempt: 1, backoff_ms: 500, failure_code: "RATE_LIMITED"})
  })
  it("preserves absent data and negative/malformed server boundaries without fabricating zero", () => {
    const [run] = projectRealtimeTraces([event(1, "run.started", 300), event(2, "model.completed", 500),
      event(3, "assistant.user_output.delta", 100, {text_delta: "answer"}), event(4, "run.completed", 200)], [])
    expect(run.firstBodyServerMs).toBeNull()
    expect(run.phases.find(p => p.kind === "model")).toMatchObject({start: null, durationMs: null, budget: "unknown"})
    expect(run.phases.find(p => p.kind === "run")?.durationMs).toBeNull()
    expect(run.evidence.warnings).toContain("run:run:invalid_clock_or_order")
    const [invalid] = projectRealtimeTraces([event(1, "run.started", 0, {}, {occurred_at: "invalid"})], [])
    expect(invalid.phases[0].start).toBeNull()
  })
  it("reports genuine zero duration only with two recorded same-clock boundaries", () => {
    const [run] = projectRealtimeTraces([event(1, "run.started", 0), event(2, "run.completed", 0)], [])
    expect(run.phases[0].durationMs).toBe(0)
  })
  it("never mixes server, phone, Android, process, or generation clocks", () => {
    const android = {clock: "android_monotonic" as const, at: 100, pid: 1, generation: 1}
    expect(traceDuration(android, {...android, at: 160})).toBe(60)
    expect(traceDuration(android, {...android, pid: 2, at: 160})).toBeNull()
    expect(traceDuration(android, {...android, generation: 2, at: 160})).toBeNull()
    expect(traceDuration(android, {clock: "server", at: T0})).toBeNull()
    expect(traceDuration(android, {...android, clock: "phone_monotonic", at: 160})).toBeNull()
    expect(traceDuration({...android, pid: undefined}, {...android, at: 160})).toBeNull()
  })
  it("uses exact local associations only and keeps unassociated audio separate", () => {
    const output = projectRealtimeTraces([event(1, "run.started", 0)], [], {localTimings: [
      local("a", "started", 1, {runId: undefined}), local("b", "completed", 101, {runId: undefined}),
      local("c", "started", 10, {operationId: "linked"}), local("d", "completed", 60, {operationId: "linked"})]})
    const run = output.find(r => r.runId === "r")!
    const orphan = output.find(r => r.runId === null)!
    expect(run.audio.firstBody?.at).toBe(10)
    expect(run.firstBodyServerMs).toBeNull()
    expect(run.phases.find(p => p.kind === "audio")?.durationMs).toBe(50)
    expect(orphan.audio.status).toBe("unassociated")
    expect(orphan.phases[0].durationMs).toBe(100)
  })
  it("does not treat gate played as physical audio or completion as spoken", () => {
    const [run] = projectRealtimeTraces([event(1, "run.completed", 100),
      event(2, "assistant.user_output.delta", 200, {text_delta: "answer", interrupt: {outcome: "played"}})], [],
    {localTimings: [local("gate", "started", 10, {physicalPlayback: false})]})
    expect(run.audio.firstBody).toBeNull()
    expect(run.evidence.missing).toContain("physical_body_audio")
  })
  it("handles out-of-order local boundaries, deduplicates and separates retry/process generations", () => {
    const started = local("start", "started", 10)
    const [run] = projectRealtimeTraces([], [], {localTimings: [local("end", "completed", 50), started, started,
      local("retry", "started", 70, {operationId: "play2"}),
      local("restart", "completed", 100, {point: {clock: "android_monotonic", at: 100, pid: 100, generation: 2}})]})
    expect(run.events).toHaveLength(4)
    expect(run.phases).toHaveLength(3)
    expect(run.phases[0]).toMatchObject({durationMs: 40, status: "completed"})
    expect(run.phases[1].durationMs).toBeNull()
    expect(run.phases[2].durationMs).toBeNull()
  })
  it("uses actual preparation reuse/overlap fields and leaves absent evidence unknown", () => {
    const [run] = projectRealtimeTraces([event(1, "input.preparation.resolved", 10,
      {status: "reused", candidate_reused: true, preparation_overlap_ms: 90}),
      event(2, "input.preparation.resolved", 20, {}, {invocation_id: "j"})], [])
    expect(run.phases[0]).toMatchObject({reused: true, overlap: true, start: null, durationMs: null})
    expect(run.phases[1]).toMatchObject({reused: null, overlap: null, status: "unrecorded"})
  })
  it("summarizes tools without copying arguments, errors, thought, secrets, or snapshot text", () => {
    const events = [event(1, "tool.requested", 0, {call_id: "call", tool_name: "look", arguments: {api_key: "sensitive"},
      private_thought: "sensitive", text_delta: "sensitive", provider: "sk-sensitive", raw: "sensitive"}),
      event(2, "tool.failed", 60, {call_id: "call", failure_code: "TIMEOUT", error: "sensitive", result: "sensitive"}),
      event(3, "thought.delta", 70, {text: "sensitive"}, {visibility: "internal"})]
    const [run] = projectRealtimeTraces(events, [snapshot("failed")])
    const serialized = JSON.stringify(run)
    expect(serialized).not.toContain("sensitive")
    expect(serialized).not.toContain("private input")
    expect(serialized).not.toContain("private output")
    expect(run.events).toHaveLength(2)
    expect(run.phases[0]).toMatchObject({status: "failed", durationMs: 60})
    expect(run.events[1].summary).toEqual({failure_code: "TIMEOUT"})
  })
  it("scopes duplicate ids by session and treats the current RunView as authoritative", () => {
    const result = projectRealtimeTraces([event(1, "run.started", 0), event(1, "run.started", 0, {}, {session_id: "other"})], [snapshot("failed")])
    expect(result).toHaveLength(2)
    expect(result[0].status).toBe("failed")
    expect(result[1].status).toBe("running")
  })
})
