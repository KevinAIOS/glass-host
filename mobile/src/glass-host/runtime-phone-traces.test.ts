import {expect, test} from "bun:test"
import {RuntimePhoneTraces, observePhoneTraceContext, type PhoneTrace} from "./runtime-phone-traces"
import type {WorkbenchTiming} from "./runtime-workbench"
function fixture() {
  let stored: string | undefined
  const sent: {session: string; events: PhoneTrace[]}[] = []
  let fail = false
  const storage = {load: () => stored, save: (v: string) => {stored = v}}
  const send = async (session: string, events: PhoneTrace[]) => {
    sent.push({session, events}); if (fail) throw new Error("network unavailable")
    return {accepted: events.map(row => row.event_id), duplicates: []}
  }
  const traces = new RuntimePhoneTraces(storage, send, "phone_one", () => 100)
  return {traces, sent, storage, send, fail: (v: boolean) => {fail = v}}
}
const stage = (phase: "started" | "completed" = "completed"): WorkbenchTiming => ({stage: "run_submit", phase,
  traceId: "trace_1", generation: 1, timestamp: 200, monotonicMs: 10, clientMessageId: "msg_1", sessionId: "s1"})
const native = (id = "android_one:1", session = "s1") => ({event: "utterance_final_timing", eventId: id,
  clockId: "android_one", monotonicMs: 50, session_id: session, utteranceId: "voice_1_1", client_message_id: "msg_1",
  lastSpeechChunkReadCompletedMonotonicMs: 30, finalDispatchedMonotonicMs: 50,
  text: "PRIVATE_TRANSCRIPT", route: {address: "PRIVATE_DEVICE"}, url: "https://secret"})

test("native timings use exact binding, exclude private fields and never merge different sessions", async () => {
  const f = fixture(); f.traces.bindInput("voice_1_1", "s1", "msg_1"); f.traces.timing(stage())
  f.traces.native(JSON.stringify([native(), native("android_one:2", "other")]))
  for (let i = 0; i < 4; i++) await f.traces.flush()
  const rows = f.sent.flatMap(batch => batch.events)
  expect(rows.find(row => row.event === "phone.native.timing")).toMatchObject({client_message_id: "msg_1", utterance_id: "voice_1_1",
    clock_id: "android_one", fields: {last_speech_read_completed_ms: 30, final_emitted_ms: 50}})
  expect(f.sent.filter(row => row.session === "other").flatMap(row => row.events)).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toMatch(/PRIVATE_|https|address/)
})

test("guardian preparation stages retain original native clock and never upload synthetic code sessions", async () => {
  const f = fixture()
  const stages = ["guardian_output_received", "speech_preparation_started", "speech_preparation_completed", "prepared_commit_wait_started", "prepared_commit_wait_completed"]
  f.traces.native(JSON.stringify(stages.flatMap((event, i) => [
    {...native(`android:guardian:${i}`), event, session_id: "s1", run_id: "run1", output_id: "out1", isAck: false, monotonicMs: 100 + i},
    {...native(`android:code:${i}`), event, session_id: "code:pill", run_id: "code:out1", output_id: "out1", isAck: false},
  ])))
  await f.traces.flush()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].events.map(e => [e.fields.stage, e.monotonic_ms])).toEqual(stages.map((stage, i) => [stage, 100 + i]))
  expect(f.sent[0].events.every(e => e.run_id === "run1" && e.output_id === "out1" && e.clock_id === "android_one")).toBe(true)
  expect(JSON.stringify(f.sent)).not.toMatch(/PRIVATE_|https|code:pill/)
})

test("failure retains stable IDs across process restart and duplicate snapshot does not resend", async () => {
  const f = fixture(); f.traces.timing(stage()); f.fail(true); await f.traces.flush()
  const before = f.sent[0]!.events[0]!.event_id
  f.fail(false)
  const resumed = new RuntimePhoneTraces(f.storage, f.send, "phone_two")
  await resumed.flush()
  expect(f.sent[1]!.events[0]!.event_id).toBe(before)
  await resumed.flush(); expect(f.sent).toHaveLength(2)
  resumed.native(JSON.stringify([native()])); await resumed.flush()
  const nativeCount = f.sent.flatMap(b => b.events).filter(row => row.event_id === "android_one:1").length
  resumed.native(JSON.stringify([native()])); await resumed.flush()
  expect(f.sent.flatMap(b => b.events).filter(row => row.event_id === "android_one:1")).toHaveLength(nativeCount)
})

test("input stage is held until accepted but abandoned native evidence is uploadable without fake message", async () => {
  const f = fixture(); f.traces.bindInput("voice_1_1", "s1", "msg_1"); f.traces.timing(stage("started"))
  f.traces.native(JSON.stringify([native()]))
  await f.traces.flush()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.events).toHaveLength(1)
  expect(f.sent[0]!.events[0]!.client_message_id).toBeUndefined()
  expect(f.sent[0]!.events[0]!.utterance_id).toBe("voice_1_1")
  f.traces.timing(stage())
  f.traces.native(JSON.stringify([{...native("android_one:binding"), event: "input_message_bound", client_message_id: "msg_1"}]))
  await f.traces.flush()
  expect(f.sent[1]!.events.some(row => row.event === "phone.input.binding")).toBe(true)
})

test("each stage observes guardian state at occurrence and clock domains remain separate", async () => {
  const f = fixture(); let on = false
  observePhoneTraceContext(() => ({guardian_enabled: on, guardian_conditions: on ? 12 : 0, camera_state: on ? "held" : "idle"}))
  f.traces.timing({...stage("started"), clientMessageId: undefined, sessionId: undefined})
  on = true; f.traces.timing(stage())
  await f.traces.flush()
  expect(f.sent[0]!.events.map(row => row.fields.guardian_enabled)).toEqual([false, true])
  expect(f.sent[0]!.events.every(row => row.clock === "phone_monotonic_ms")).toBe(true)
})

test("account clear prevents an in-flight response from restoring old evidence", async () => {
  let release!: (v: {accepted: string[]; duplicates: string[]}) => void
  let stored = ""
  const traces = new RuntimePhoneTraces({load: () => undefined, save: v => {stored = v}},
    () => new Promise(resolve => {release = resolve}), "phone_one")
  traces.timing(stage()); const upload = traces.flush(); traces.clear()
  release({accepted: [], duplicates: []}); await upload
  expect(JSON.parse(stored).queue).toEqual([])
})

test("identical utterance IDs in different native startups retain separate exact bindings", async () => {
  const f = fixture(); f.traces.bindInput("voice_1_1", "s1", "msg_1"); f.traces.timing(stage())
  f.traces.native(JSON.stringify([{...native("android_one:binding"), event: "input_message_bound", client_message_id: "msg_1"}]))
  for (let i = 0; i < 4; i++) await f.traces.flush()
  const old = f.sent.flatMap(batch => batch.events).find(row => row.event === "phone.input.binding")!
  const resumed = new RuntimePhoneTraces(f.storage, f.send, "phone_two")
  resumed.bindInput("voice_1_1", "s1", "msg_2")
  resumed.timing({...stage(), clientMessageId: "msg_2"})
  resumed.native(JSON.stringify([{...native("android_two:binding"), event: "input_message_bound", clockId: "android_two", client_message_id: "msg_2"}]))
  for (let i = 0; i < 4; i++) await resumed.flush()
  const next = f.sent.flatMap(batch => batch.events).find(row => row.event_id === "android_two:binding")!
  expect(old).toMatchObject({client_message_id: "msg_1", clock_id: "android_one", utterance_id: "voice_1_1"})
  expect(next).toMatchObject({client_message_id: "msg_2", clock_id: "android_two", utterance_id: "voice_1_1"})
})

test("target frame serializer uses guardian binding vocabulary and retains native clock provenance", async () => {
  const f = fixture()
  f.traces.native(JSON.stringify([{eventId: "android_one:frame:frame_1", event: "target_frame_timing", clockId: "android_one",
    monotonicMs: 500, session_id: "s1", trace_id: "frame_1", run_id: "run_1"}]))
  await f.traces.flush()
  expect(f.sent[0]!.events).toEqual([{event_id: "android_one:frame:frame_1:run_1", event: "phone.frame.binding",
    clock: "android_elapsed_realtime_ms", clock_id: "android_one", monotonic_ms: 500, run_id: "run_1",
    fields: {stage: "target_frame_timing", trace_id: "frame_1", frame_timestamp_basis: "native_mark_on_js_callback_not_sensor_capture"}}])
})

test("restored old-clock rows retain authoritative native identity despite the current JS utterance map", async () => {
  const f = fixture()
  f.traces.timing(stage())
  f.traces.bindInput("voice_1_1", "s1", "msg_2")
  f.traces.timing({...stage(), clientMessageId: "msg_2"})
  f.traces.native(JSON.stringify([
    {...native("android_old:binding"), event: "input_message_bound", clockId: "android_old", client_message_id: "msg_1"},
    {...native("android_old:final"), clockId: "android_old", client_message_id: "msg_1"},
    {...native("android_new:binding"), event: "input_message_bound", clockId: "android_new", client_message_id: "msg_2"},
    {...native("android_new:final"), clockId: "android_new", client_message_id: "msg_2"},
    {...native("android_orphan:final"), clockId: "android_orphan", session_id: undefined, client_message_id: undefined},
  ]))
  for (let i = 0; i < 5; i++) await f.traces.flush()
  const rows = f.sent.flatMap(batch => batch.events)
  expect(rows.filter(row => row.clock_id === "android_old").map(row => row.client_message_id)).toEqual(["msg_1", "msg_1"])
  expect(rows.filter(row => row.clock_id === "android_new").map(row => row.client_message_id)).toEqual(["msg_2", "msg_2"])
  expect(rows.some(row => row.clock_id === "android_orphan")).toBe(false)
})

test("playback uses its own native observation before diagnostic recording delay", async () => {
  const f = fixture()
  f.traces.native(JSON.stringify([
    {eventId: "android_one:head", event: "first_content_head_advanced", clockId: "android_one", session_id: "s1", output_id: "o1", monotonicMs: 5000, firstContentHeadAdvancedMonotonicMs: 2000},
    {eventId: "android_one:segment", event: "segment_content_head_advanced", clockId: "android_one", session_id: "s1", output_id: "o2", monotonicMs: 6000, firstContentHeadAdvancedMonotonicMs: 2000, segmentContentHeadAdvancedMonotonicMs: 4000, headObservationBasis: "audiotrack_marker_callback"},
    {eventId: "android_one:media", event: "selected_audio_progress", clockId: "android_one", session_id: "s1", output_id: "o3", monotonicMs: 8000, selectedAudioProgressMonotonicMs: 7000},
    {eventId: "android_one:bad", event: "first_content_head_advanced", clockId: "android_one", session_id: "s1", output_id: "o4", monotonicMs: 9000, firstContentHeadAdvancedMonotonicMs: 10000},
  ]))
  await f.traces.flush()
  expect(f.sent[0]!.events.map(e => e.monotonic_ms)).toEqual([2000, 4000, 7000, 9000])
  expect(f.sent[0]!.events[1]!.fields.playback_basis).toBe("audio_track_marker")
})

function retryFixture() {
  let now = 0, stored: string | undefined
  const sent: {session: string; events: PhoneTrace[]}[] = []
  const failing = new Set<string>()
  const storage = {load: () => stored, save: (value: string) => {stored = value}}
  const send = async (session: string, events: PhoneTrace[]) => {
    sent.push({session, events})
    if (events.some(e => failing.has(`${session}/${e.client_message_id ?? ""}`))) throw new Error("TRACE_ASSOCIATION_NOT_RECORDED")
    return {accepted: events.map(e => e.event_id), duplicates: []}
  }
  const traces = new RuntimePhoneTraces(storage, send, "phone_retry", () => now)
  const binding = (eventId: string, messageId: string, session = "s1") => traces.native(JSON.stringify([
    {...native(eventId, session), event: "input_message_bound", client_message_id: messageId},
  ]))
  return {traces, sent, storage, send, binding, failing, at: (value: number) => {now = value}}
}

test("failed diagnostic groups back off while a new accepted input and playback upload normally", async () => {
  const f = retryFixture();f.failing.add("s1/stale")
  f.binding("android_one:stale", "stale");await f.traces.flush()
  f.traces.timing(stage())
  f.traces.native(JSON.stringify([{...native("android_one:playback"), event: "first_content_head_advanced", client_message_id: undefined,
    utteranceId: undefined, output_id: "output_new", run_id: "run_new", isAck: false, firstContentHeadAdvancedMonotonicMs: 45}]))
  f.at(2000);await f.traces.flush();await f.traces.flush();await f.traces.flush()
  expect(f.sent).toHaveLength(3)
  expect(f.sent[1]!.events[0]!.client_message_id).toBe("msg_1")
  expect(f.sent[2]!.events[0]!.output_id).toBe("output_new")
  expect(JSON.parse(f.storage.load()!).queue.map((e: {value: PhoneTrace}) => e.value.event_id)).toEqual(["android_one:stale"])
  f.at(9999);await f.traces.flush();expect(f.sent).toHaveLength(3)
  f.at(10000);await f.traces.flush();expect(f.sent).toHaveLength(4)
  expect(f.sent[3]!.events[0]!.event_id).toBe("android_one:stale")
})

test("retry delay increases 10/20/40 seconds then caps at 60 and success resets it", async () => {
  const f = retryFixture();f.failing.add("s1/stale");f.binding("android_one:retry", "stale")
  let time = 0
  for (const delay of [10000, 20000, 40000, 60000, 60000]) {
    f.at(time);await f.traces.flush();const count = f.sent.length
    f.at(time + delay - 1);await f.traces.flush();expect(f.sent).toHaveLength(count)
    time += delay
  }
  f.failing.clear();f.at(time);await f.traces.flush()
  expect(JSON.parse(f.storage.load()!).queue).toHaveLength(0)
  f.binding("android_one:retry_new", "stale");await f.traces.flush()
  expect(f.sent.at(-1)!.events[0]!.event_id).toBe("android_one:retry_new")
  f.failing.add("s1/stale");f.binding("android_one:retry_again", "stale");await f.traces.flush()
  const count = f.sent.length;f.at(time + 9999);await f.traces.flush();expect(f.sent).toHaveLength(count)
  f.at(time + 10000);await f.traces.flush();expect(f.sent).toHaveLength(count + 1)
})

test("retry groups include session identity and do not loosen acceptance gating", async () => {
  const f = retryFixture();f.failing.add("s1/shared")
  f.binding("android_one:shared1", "shared", "s1");await f.traces.flush()
  f.binding("android_one:shared2", "shared", "s2")
  f.traces.timing({...stage("started"), clientMessageId: "unaccepted"})
  await f.traces.flush();await f.traces.flush()
  expect(f.sent.map(b => b.session)).toEqual(["s1", "s2"])
  expect(f.sent.flatMap(b => b.events).some(e => e.client_message_id === "unaccepted")).toBe(false)
})

test("process restore retains failed evidence and account clear resets retry state", async () => {
  const f = retryFixture();f.failing.add("s1/stale");f.binding("android_one:old", "stale");await f.traces.flush()
  f.failing.clear()
  const restored = new RuntimePhoneTraces(f.storage, f.send, "phone_restored", () => 0)
  await restored.flush()
  expect(f.sent[1]!.events[0]!.event_id).toBe("android_one:old")
  f.traces.clear();f.binding("android_one:new_account", "stale");await f.traces.flush()
  expect(f.sent.at(-1)!.events[0]!.event_id).toBe("android_one:new_account")
})

test("an old in-flight failure after account clear cannot add backoff to the new account", async () => {
  let fail!: (error: Error) => void, calls = 0
  const traces = new RuntimePhoneTraces({load: () => undefined, save: () => undefined}, async (_session, events) => {
    calls++
    if (calls === 1) return await new Promise((_resolve, reject) => {fail = reject})
    return {accepted: events.map(e => e.event_id), duplicates: []}
  }, "phone_epoch", () => 0)
  const binding = (id: string) => traces.native(JSON.stringify([{...native(id), event: "input_message_bound"}]))
  binding("android_one:old_failure");const upload = traces.flush();traces.clear();binding("android_one:new_failure")
  fail(new Error("old failure"));await upload;await traces.flush()
  expect(calls).toBe(2)
})

test("retry bookkeeping stays bounded without discarding any failed evidence", async () => {
  const f = retryFixture()
  for (let i = 0; i < 129; i++) {f.failing.add(`s1/stale_${i}`);f.binding(`android_one:bounded_${i}`, `stale_${i}`);await f.traces.flush()}
  expect(f.sent).toHaveLength(129)
  expect(JSON.parse(f.storage.load()!).queue).toHaveLength(129)
  // The oldest retry state is evicted at the bound; its evidence and ID survive.
  await f.traces.flush()
  expect(f.sent).toHaveLength(130)
  expect(f.sent.at(-1)!.events[0]!.event_id).toBe("android_one:bounded_0")
  expect(JSON.parse(f.storage.load()!).queue).toHaveLength(129)
})

test("output milestones retain exact output/run/session and supplied JS time, once per phase", async () => {
  const f = fixture()
  f.traces.outputTiming({phase: "first_text", outputId: "out_1", sessionId: "s1", runId: "run_1", monotonicMs: 450})
  f.traces.outputTiming({phase: "first_text", outputId: "out_1", sessionId: "s1", runId: "run_1", monotonicMs: 999})
  f.traces.outputTiming({phase: "first_segment_queued", outputId: "out_1", sessionId: "s1", runId: "run_1", monotonicMs: 620})
  f.traces.outputTiming({phase: "first_segment_queued", outputId: "out_1", sessionId: "s1", runId: "run_1", monotonicMs: 999})
  await f.traces.flush()
  expect(f.sent[0]!.events.map(e => ({stage: e.fields.stage, at: e.monotonic_ms}))).toEqual([
    {stage: "output_first_text", at: 450}, {stage: "output_first_segment_queued", at: 620}])
  for (const event of f.sent[0]!.events) expect(event).toMatchObject({event: "phone.native.timing", output_id: "out_1", run_id: "run_1", clock: "phone_monotonic_ms", clock_id: "phone_one"})
  expect(f.sent[0]!.session).toBe("s1")
})

test("output milestones drop absent or invalid evidence instead of inventing clock or association", async () => {
  const f = fixture()
  const valid = {phase: "first_text" as const, outputId: "out", sessionId: "s1", runId: "run", monotonicMs: 123}
  for (const changes of [{phase: undefined}, {sessionId: undefined}, {sessionId: "../other"}, {outputId: ""}, {runId: "../run"},
    {monotonicMs: undefined}, {monotonicMs: NaN}, {monotonicMs: Infinity}, {monotonicMs: -1}]) f.traces.outputTiming({...valid, ...changes})
  await f.traces.flush();expect(f.sent).toHaveLength(0)
  f.traces.outputTiming({...valid, runId: undefined, monotonicMs: 0});await f.traces.flush()
  expect(f.sent[0]!.events[0]!).toMatchObject({monotonic_ms: 0, output_id: "out"})
  expect(f.sent[0]!.events[0]!.run_id).toBeUndefined()
})

test("output milestone dedup is session scoped, account clear resets it, and phases do not imply playback", async () => {
  const f = fixture(), event = {phase: "first_text" as const, outputId: "out", sessionId: "s1", monotonicMs: 123}
  f.traces.outputTiming(event);f.traces.outputTiming({...event, sessionId: "s2"})
  await f.traces.flush();await f.traces.flush()
  expect(f.sent.map(batch => batch.session)).toEqual(["s1", "s2"])
  f.traces.clear();f.traces.outputTiming(event);await f.traces.flush()
  expect(f.sent).toHaveLength(3)
  expect(f.sent[2]!.events[0]!.fields).toEqual({stage: "output_first_text"})
})

test("output milestone dedup has a 128-output bound without limiting the evidence queue", async () => {
  const f = fixture()
  for (let i = 0; i < 129; i++) f.traces.outputTiming({phase: "first_text", outputId: `out_${i}`, sessionId: "s1", monotonicMs: i})
  f.traces.outputTiming({phase: "first_text", outputId: "out_128", sessionId: "s1", monotonicMs: 200})
  f.traces.outputTiming({phase: "first_text", outputId: "out_0", sessionId: "s1", monotonicMs: 201})
  for (let i = 0; i < 3; i++) await f.traces.flush()
  const events = f.sent.flatMap(batch => batch.events)
  expect(events).toHaveLength(130)
  expect(events.filter(e => e.output_id === "out_128")).toHaveLength(1)
  expect(events.filter(e => e.output_id === "out_0").map(e => e.monotonic_ms)).toEqual([0, 201])
})

test("restored unaccepted bindings cannot delay new real submission or output evidence", async () => {
  const f = retryFixture()
  for (let i = 0; i < 17; i++) {f.failing.add(`s1/stale_${i}`);f.binding(`android_one:restored_${i}`, `stale_${i}`)}
  await Promise.resolve()
  const restored = new RuntimePhoneTraces(f.storage, f.send, "phone_fresh", () => 0)
  restored.timing(stage())
  restored.outputTiming({phase: "first_text", outputId: "out_fresh", sessionId: "s1", runId: "run_fresh", monotonicMs: 500})
  await restored.flush()
  expect(f.sent[0]!.events[0]!.client_message_id).toBe("msg_1")
  await restored.flush()
  expect(f.sent[1]!.events[0]!.output_id).toBe("out_fresh")
  expect(JSON.parse(f.storage.load()!).queue).toHaveLength(17)
  await restored.flush()
  expect(f.sent[2]!.events[0]!.event_id).toBe("android_one:restored_0")
})

test("background groups receive every fourth ready attempt under continuous priority load, including failures", async () => {
  const f = retryFixture()
  f.failing.add("s1/stale_a");f.failing.add("s1/stale_b")
  f.binding("android_one:background_a", "stale_a");f.binding("android_one:background_b", "stale_b")
  for (let i = 0; i < 6; i++) f.traces.outputTiming({phase: "first_text", outputId: `out_fair_${i}`, runId: `run_fair_${i}`, sessionId: "s1", monotonicMs: i})
  for (let i = 0; i < 8; i++) await f.traces.flush()
  expect(f.sent.map(b => b.events[0]!.output_id ?? b.events[0]!.event_id)).toEqual([
    "out_fair_0", "out_fair_1", "out_fair_2", "android_one:background_a",
    "out_fair_3", "out_fair_4", "out_fair_5", "android_one:background_b"])
  expect(JSON.parse(f.storage.load()!).queue).toHaveLength(2)
})

test("account clear resets priority fairness without carrying old account scheduling state", async () => {
  const f = retryFixture()
  for (let i = 0; i < 3; i++) f.traces.outputTiming({phase: "first_text", outputId: `old_out_${i}`, runId: `old_run_${i}`, sessionId: "s1", monotonicMs: i})
  for (let i = 0; i < 3; i++) await f.traces.flush()
  f.traces.clear();f.binding("android_one:background_after_clear", "stale")
  f.traces.outputTiming({phase: "first_text", outputId: "new_out", sessionId: "s1", monotonicMs: 1})
  await f.traces.flush()
  expect(f.sent.at(-1)!.events[0]!.output_id).toBe("new_out")
})

test("preparation cancellation keeps exact turn and candidate through batching", async () => {
  const f = fixture()
  f.traces.timing({...stage(), stage: "memory_preparation", phase: "received",
    preparationReason: "input_changed", preparationPhase: "cancel", candidateId: "candidate_one"})
  f.traces.timing(stage())
  await f.traces.flush()
  expect(f.sent.flatMap(b => b.events).find(e => e.fields.stage === "memory_preparation")).toMatchObject({
    client_message_id: "msg_1", clock: "phone_monotonic_ms", fields: {
      preparation_reason: "input_changed", preparation_phase: "cancel", candidate_id: "candidate_one"}})
})
