import {expect, test} from "bun:test"
import {loadConversationData, overlayNativeConversation, parseConversationData, parseNativeCodeGuardians} from "./conversation-data"

const native = (stage: string, at: number, fields: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  event_id: `event-${stage}-${at}`, event: "phone.native.timing", clock: "android_elapsed_realtime_ms", clock_id: "boot1",
  monotonic_ms: at, fields: {stage, ...fields}, ...extra,
})
function fixture() {
  return {schema_version: "aios.conversation_trace/v1", session_id: "s", private_payload: {secret: "PRIVATE"}, turns: [{
    client_message_id: "m", session_id: "s", input_at: "2026-10-22T00:00:00Z", text: "问题",
    outputs: [{output_id: "o", run_id: "r", text: "答案", first_text_at: "2026-10-22T00:00:01Z", tool_payload: "PRIVATE"}],
    phone_end_to_end: {status: "measured", clock: "android_elapsed_realtime_ms", clock_id: "boot1", output_id: "o",
      start_monotonic_ms: 100, end_monotonic_ms: 2100, duration_ms: 2000, basis: "last_speech_read_completed_to_phone_playback_progress"},
    durations: {input_to_job_queued_ms: 10, scheduler_queue_ms: 20, started_to_dispatch_ms: 30,
      dispatch_to_first_public_text_ms: 940, input_to_first_public_text_ms: 1000},
    provider_calls: [{metrics: {total_ms: 90000, ttft_ms: 300}, private_prompt: "PRIVATE"}],
    phone_stages: [native("utterance_final_timing", 600, {last_speech_read_completed_ms: 100, final_emitted_ms: 600, asr_source: "local"}, {client_message_id: "m", utterance_id: "u"}),
      native("first_content_head_advanced", 2100, {speech_request_started_ms: 1800, is_ack: false}, {output_id: "o"}),
      {event: "phone.input.stage", client_message_id: "m", fields: {stage: "run_submit", phase: "completed", elapsed_ms: 50}}],
    failures: [], missing: [], guardian_load: {observations: [{guardian_enabled: true, guardian_conditions: 4}]},
  }], guardian_traces: [] as unknown[]}
}

function missingNativeData() {
  const raw = fixture()
  Object.assign(raw.turns[0], {phone_stages: [], phone_end_to_end: {status: "missing_input"}})
  return parseConversationData(raw, "s")
}
function nativeCache() {
  return [
    {event: "utterance_final_timing", session_id: "s", client_message_id: "m", utteranceId: "u", clock: "android_elapsed_realtime_ms", clockId: "boot1",
      monotonicMs: 620, lastSpeechChunkReadCompletedMonotonicMs: 100, finalDispatchedMonotonicMs: 600, asrSource: "cloud", private_payload: "PRIVATE"},
    {event: "first_content_head_advanced", session_id: "s", output_id: "o", clock: "android_elapsed_realtime_ms", clockId: "boot1", isAck: false,
      monotonicMs: 3100, firstContentHeadAdvancedMonotonicMs: 2100, speechRequestStartedMonotonicMs: 1800, private_payload: "PRIVATE"},
  ] as Array<Record<string, unknown>>
}

test("native cache supplements missing total, ASR and voice using exact IDs and own observation time", () => {
  const data = missingNativeData(), before = JSON.stringify(data)
  const overlaid = overlayNativeConversation(data, JSON.stringify(nativeCache())), turn = overlaid.turns[0]
  expect(turn.total).toMatchObject({milliseconds: 2000, start: 100, end: 2100, clockKey: "android:boot1",
    basis: "phone_speech_end_to_playback_excludes_bluetooth_transport_and_acoustics"})
  expect(turn.stages.asr.milliseconds).toBe(500)
  expect(turn.stages.voice.milliseconds).toBe(300)
  expect(turn.asrSource).toBe("cloud")
  expect(turn.stages.activitySnapshot).toBe(data.turns[0].stages.activitySnapshot)
  expect(turn.stages.sentenceBuffer).toBe(data.turns[0].stages.sentenceBuffer)
  expect(turn.missing).not.toContain("phoneEndToEnd")
  expect(turn.missing).not.toContain("phone_speech_end_to_playback")
  expect(turn.missing).not.toContain("asr")
  expect(turn.missing).not.toContain("voice")
  expect(JSON.stringify(overlaid)).not.toContain("PRIVATE")
  expect(JSON.stringify(data)).toBe(before)
})

test("native overlay never replaces API measured total or measured component intervals", () => {
  const data = parseConversationData(fixture(), "s"), rows = nativeCache()
  rows[0].lastSpeechChunkReadCompletedMonotonicMs = 200
  rows[1].firstContentHeadAdvancedMonotonicMs = 2200
  const overlaid = overlayNativeConversation(data, JSON.stringify(rows))
  expect(overlaid).toBe(data)
  expect(overlaid.turns[0].total).toBe(data.turns[0].total)
  expect(overlaid.turns[0].stages.asr.milliseconds).toBe(500)
  expect(overlaid.turns[0].stages.voice.milliseconds).toBe(300)
})

test("native overlay refuses wrong session, message, output, clock and acknowledgement associations", () => {
  for (const change of [
    (rows: Array<Record<string, unknown>>) => {rows[0].session_id = "other"},
    (rows: Array<Record<string, unknown>>) => {rows[0].client_message_id = "other"},
    (rows: Array<Record<string, unknown>>) => {rows[0].utteranceId = "illegal id"},
    (rows: Array<Record<string, unknown>>) => {rows[0].clock = "phone_monotonic_ms"},
    (rows: Array<Record<string, unknown>>) => {rows[0].clockId = "bad clock"},
    (rows: Array<Record<string, unknown>>) => {rows[1].session_id = "other"},
    (rows: Array<Record<string, unknown>>) => {rows[1].output_id = "other"},
    (rows: Array<Record<string, unknown>>) => {rows[1].clockId = "other"},
    (rows: Array<Record<string, unknown>>) => {rows[1].clock = "server_utc"},
    (rows: Array<Record<string, unknown>>) => {rows[1].isAck = true},
  ]) {
    const rows = nativeCache();change(rows)
    const turn = overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0]
    expect(turn.total.milliseconds).toBeNull()
    expect(turn.stages.voice.milliseconds).toBeNull()
  }
})

test("native overlay fails closed on ambiguous input clock, utterance or speech-end identity", () => {
  for (const patch of [{clockId: "boot2"}, {utteranceId: "u2"}, {lastSpeechChunkReadCompletedMonotonicMs: 101}]) {
    const rows = nativeCache();rows.push({...rows[0], ...patch})
    const data = missingNativeData()
    expect(overlayNativeConversation(data, JSON.stringify(rows))).toBe(data)
  }
  const rows = nativeCache()
  Object.assign(rows[0], {clockId: "boot:1", utteranceId: "u"})
  rows.push({...rows[0], clockId: "boot", utteranceId: "1:u"})
  rows[1].clockId = "boot:1"
  const data = missingNativeData()
  expect(overlayNativeConversation(data, JSON.stringify(rows))).toBe(data)
})

test("native overlay uses each playback event's own marker and earliest valid output", () => {
  for (const [event, ownField] of [["segment_content_head_advanced", "segmentContentHeadAdvancedMonotonicMs"],
    ["selected_audio_progress", "selectedAudioProgressMonotonicMs"]]) {
    const rows = nativeCache()
    rows[1] = {...rows[1], event, firstContentHeadAdvancedMonotonicMs: 200, [ownField]: 2100}
    expect(overlayNativeConversation(missingNativeData(), JSON.stringify({events: rows})).turns[0].total.milliseconds).toBe(2000)
    delete rows[1][ownField]
    expect(overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0].total.milliseconds).toBeNull()
  }
  const rows = nativeCache()
  rows.push({...rows[1], firstContentHeadAdvancedMonotonicMs: 1900, speechRequestStartedMonotonicMs: 1750})
  const turn = overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0]
  expect(turn.total.milliseconds).toBe(1800)
  expect(turn.stages.voice.milliseconds).toBe(150)
})

test("native overlay validates capture and playback observation boundaries", () => {
  for (const patch of [{firstContentHeadAdvancedMonotonicMs: 99}, {firstContentHeadAdvancedMonotonicMs: 3200},
    {firstContentHeadAdvancedMonotonicMs: -1}]) {
    const rows = nativeCache();Object.assign(rows[1], patch)
    expect(overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0].total.milliseconds).toBeNull()
  }
  for (const finalDispatchedMonotonicMs of [99, 621, -1]) {
    const rows = nativeCache();rows[0].finalDispatchedMonotonicMs = finalDispatchedMonotonicMs
    expect(overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0].stages.asr.milliseconds).toBeNull()
  }
  const rows = nativeCache();rows[0].monotonicMs = 99
  expect(overlayNativeConversation(missingNativeData(), JSON.stringify(rows)).turns[0].total.milliseconds).toBeNull()
})

test("malformed or oversized native caches are no-ops", () => {
  const data = missingNativeData()
  for (const raw of ["", "not json", "null", "{}", "[".repeat(1_048_577), JSON.stringify(["奶".repeat(350_000)])])
    expect(overlayNativeConversation(data, raw)).toBe(data)
})

test("projects public conversation and independent measured stages without summing model work", () => {
  const data = parseConversationData(fixture(), "s"), turn = data.turns[0]
  expect(turn.text).toBe("问题")
  expect(turn.replies).toEqual([{id: "o", runId: "r", text: "答案", firstTextAt: "2026-10-22T00:00:01Z"}])
  expect(turn.total.milliseconds).toBe(2000)
  expect(turn.total.clockKey).toBe("android:boot1")
  expect(turn.stages.asr).toMatchObject({milliseconds: 500, start: 100, end: 600, clockKey: "android:boot1"})
  expect(turn.stages.submission.milliseconds).toBe(50)
  expect(turn.stages.serverAdmission.milliseconds).toBe(60)
  expect(turn.stages.dispatchToFirstText.milliseconds).toBe(940)
  expect(turn.stages.serverFirstText.milliseconds).toBe(1000)
  expect(turn.stages.voice.milliseconds).toBe(300)
  expect(turn.asrSource).toBe("local")
  expect(turn.guardianLoad).toEqual({enabled: true, conditions: 4})
  expect(JSON.stringify(data)).not.toContain("PRIVATE")
  expect(JSON.stringify(data)).not.toContain("90000")
})

test("missing or inconsistent total never becomes zero or a sum of available stages", () => {
  for (const value of [{status: "missing_input"}, {status: "measured", duration_ms: 2000},
    {...fixture().turns[0].phone_end_to_end, duration_ms: 1},
    {...fixture().turns[0].phone_end_to_end, clock: "server_utc"},
    {...fixture().turns[0].phone_end_to_end, output_id: "other"}]) {
    const raw = fixture();Object.assign(raw.turns[0], {phone_end_to_end: value})
    const turn = parseConversationData(raw, "s").turns[0]
    expect(turn.total.milliseconds).toBeNull()
    expect(turn.total.missingReason).not.toBeNull()
    expect(turn.missing).toContain("phoneEndToEnd")
    expect(turn.stages.serverFirstText.milliseconds).toBe(1000)
  }
})

test("exact same-clock binding is required for ASR; unrelated input is never selected by proximity", () => {
  const raw = fixture()
  Object.assign(raw.turns[0], {phone_stages: [
    native("input_message_bound", 601, {}, {event: "phone.input.binding", client_message_id: "m", utterance_id: "u"}),
    native("utterance_final_timing", 600, {last_speech_read_completed_ms: 100, final_emitted_ms: 600, asr_source: "cloud"}, {utterance_id: "u"}),
  ]})
  expect(parseConversationData(raw, "s").turns[0].stages.asr.milliseconds).toBe(500)
  Object.assign(raw.turns[0].phone_stages[1], {clock_id: "other-boot"})
  expect(parseConversationData(raw, "s").turns[0].stages.asr.milliseconds).toBeNull()
  Object.assign(raw.turns[0].phone_stages[1], {clock_id: "boot1", client_message_id: "other-message"})
  expect(parseConversationData(raw, "s").turns[0].stages.asr.milliseconds).toBeNull()
})

test("ambiguous native clocks and acknowledgements cannot produce a voice duration", () => {
  const raw = fixture();Object.assign(raw.turns[0], {phone_end_to_end: {status: "missing_input"}})
  raw.turns[0].phone_stages.push(native("first_content_head_advanced", 10, {speech_request_started_ms: 1, is_ack: false}, {output_id: "o", clock_id: "other"}))
  expect(parseConversationData(raw, "s").turns[0].stages.voice.milliseconds).toBeNull()
  raw.turns[0].phone_stages.pop();Object.assign(raw.turns[0].phone_stages[1].fields, {is_ack: true})
  expect(parseConversationData(raw, "s").turns[0].stages.voice.milliseconds).toBeNull()
})

test("validates the requested session and drops mismatched or duplicate rows", () => {
  expect(() => parseConversationData({...fixture(), session_id: "other"}, "s")).toThrow()
  expect(() => parseConversationData(null, "s")).toThrow()
  const raw = fixture();raw.turns.push({...raw.turns[0], session_id: "other"}, raw.turns[0])
  expect(parseConversationData(raw, "s").turns).toHaveLength(1)
  expect(parseConversationData(raw, "s").warnings).toHaveLength(2)
})

test("guardian timing only joins its exact frame and output on the same named clock", () => {
  const raw = fixture()
  raw.guardian_traces = [{trace_id: "frame1", run_ids: ["r"], output_ids: ["o"], missing: [], confirmation_event_ids: ["confirmed"],
    duration_ms: 2000, phone_end_to_end: {status: "measured", duration_ms: 2000, basis: "native_frame_callback_to_phone_playback_progress"},
    frames: [{clock: "android_elapsed_realtime_ms", clock_id: "boot1", monotonic_ms: 100, run_id: "r", frame_timestamp_basis: "native_mark_on_js_callback_not_sensor_capture"}],
    confirmations: [{event_id: "confirmed"}],
    phone_output_stages: [{clock: "android_elapsed_realtime_ms", clock_id: "boot1", monotonic_ms: 2100,
      run_id: "r", output_id: "o", stage: "first_content_head_advanced", is_ack: false}]}]
  let guardian = parseConversationData(raw, "s").guardians[0]
  expect(guardian.total.milliseconds).toBe(2000)
  expect(guardian.replies[0].id).toBe("o")
  expect(guardian.runIds).toEqual(["r"])
  const original = JSON.stringify(raw)
  for (const change of [
    (trace: any) => {trace.duration_ms = null},
    (trace: any) => {trace.phone_end_to_end.status = "missing_or_ambiguous_phone_boundaries"},
    (trace: any) => {trace.phone_end_to_end.duration_ms = 100},
    (trace: any) => {delete trace.phone_end_to_end},
    (trace: any) => {trace.frames[0].frame_timestamp_basis = "sensor_capture"},
    (trace: any) => {trace.confirmations = []},
    (trace: any) => {trace.confirmations = [{event_id: "unrelated"}]},
    (trace: any) => {trace.frames.push({...trace.frames[0], monotonic_ms: 101})},
  ]) {
    const modified = JSON.parse(original);change(modified.guardian_traces[0])
    expect(parseConversationData(modified, "s").guardians[0].total.milliseconds).toBeNull()
  }
  const noConfirmation = JSON.parse(original);noConfirmation.guardian_traces[0].confirmations = [{}]
  expect(parseConversationData(noConfirmation, "s").guardians[0].hasConfirmation).toBe(false)
  const unknownBasis = JSON.parse(original);delete unknownBasis.guardian_traces[0].frames[0].frame_timestamp_basis
  expect(parseConversationData(unknownBasis, "s").guardians[0].hasFrame).toBe(false)
  const trace = raw.guardian_traces[0] as {phone_output_stages: Array<{clock_id: string}>}
  trace.phone_output_stages[0].clock_id = "other"
  guardian = parseConversationData(raw, "s").guardians[0]
  expect(guardian.total.milliseconds).toBeNull()
})

test("slow successes stay visible and failures do not expose raw tools", () => {
  const raw = fixture();raw.turns[0].outputs[0].text = "";raw.turns[0].failures = [{private_payload: "PRIVATE"}] as never
  const turn = parseConversationData(raw, "s").turns[0]
  expect(turn.status).toBe("failed")
  expect(turn.total.milliseconds).toBe(2000)
  expect(JSON.stringify(turn)).not.toContain("PRIVATE")
  raw.turns[0].failures = [];raw.turns[0].outputs[0].text = "慢回复"
  Object.assign(raw.turns[0].phone_end_to_end, {end_monotonic_ms: 30100, duration_ms: 30000})
  expect(parseConversationData(raw, "s").turns[0].total.milliseconds).toBe(30000)
})

test("loader performs exactly one read against the existing trace route", async () => {
  const calls: string[] = []
  const data = await loadConversationData(async path => {calls.push(path);return fixture()}, "s")
  expect(data.sessionId).toBe("s")
  expect(calls).toEqual(["/api/v1/sessions/s/trace?limit=100"])
  await expect(loadConversationData(async () => {throw new Error("must not fetch")}, "../secret")).rejects.toThrow("INVALID_CONVERSATION_SESSION_ID")
})

test("sentence queue interval requires exact output and one JS clock; snapshot is a separate input interval", () => {
  const raw = fixture()
  raw.turns[0].phone_stages.push(
    native("output_first_text", 1000, {}, {clock: "phone_monotonic_ms", clock_id: "js1", output_id: "o"}),
    native("output_first_segment_queued", 1600, {}, {clock: "phone_monotonic_ms", clock_id: "js1", output_id: "o"}),
    {event: "phone.input.stage", client_message_id: "m", fields: {stage: "activity_snapshot", phase: "completed", elapsed_ms: 1550}},
  )
  let t = parseConversationData(raw, "s").turns[0]
  expect(t.stages.sentenceBuffer).toMatchObject({milliseconds: 600, clockKey: "phone-js:js1", start: 1000, end: 1600})
  expect(t.stages.activitySnapshot.milliseconds).toBe(1550)
  expect(t.total.milliseconds).toBe(2000)
  Object.assign(raw.turns[0].phone_stages[4], {clock_id: "other-js"})
  t = parseConversationData(raw, "s").turns[0]
  expect(t.stages.sentenceBuffer.milliseconds).toBeNull()
})

function guardianNativeCache() {
  const base = {session_id: "code:pills", run_id: "code:o1", output_id: "o1", isAck: false,
    clock: "android_elapsed_realtime_ms", clockId: "boot1", private_payload: "PRIVATE"}
  return [
    {...base, event: "target_frame_timing", trace_id: "frame1", monotonicMs: 11200, frameCallbackMonotonicMs: 1000,
      frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture"},
    {...base, event: "guardian_output_received", monotonicMs: 5000},
    {...base, event: "speech_preparation_started", monotonicMs: 5100},
    {...base, event: "speech_preparation_completed", monotonicMs: 11000},
    {...base, event: "prepared_commit_wait_started", monotonicMs: 10500},
    {...base, event: "prepared_commit_wait_completed", monotonicMs: 11000},
    {...base, event: "selected_audio_progress", monotonicMs: 12300, selectedAudioProgressMonotonicMs: 12280,
      speechRequestStartedMonotonicMs: 11759},
  ] as Array<Record<string, unknown>>
}
const codeGuardian = (rows = guardianNativeCache()) => parseNativeCodeGuardians(JSON.stringify(rows), "code:pills", ["code:o1"]).guardians[0]
test("code guardian uses exact callback and own playback marker with independent preparation stages", () => {
  const g = codeGuardian()
  expect(g.total).toMatchObject({milliseconds: 11280, start: 1000, end: 12280, clockKey: "android:boot1"})
  expect(g.stages?.frameToOutput.milliseconds).toBe(4000)
  expect(g.stages?.outputToPreparation.milliseconds).toBe(100)
  expect(g.stages?.phonePreparation.milliseconds).toBe(5900)
  expect(g.stages?.commitWait.milliseconds).toBe(500)
  expect(g.stages?.preparationToPlayer.milliseconds).toBe(759)
  expect(g.stages?.playerStart.milliseconds).toBe(521)
  expect(g.stages?.confirmation.milliseconds).toBeNull()
  expect(g.hasConfirmation).toBe(false)
  expect(g.missing).toContain("confirmation")
  expect(JSON.stringify(g)).not.toContain("PRIVATE")
})
test("prepared audio before confirmation keeps its earlier interval; negative output-to-preparation is missing", () => {
  const rows = guardianNativeCache()
  rows[2].monotonicMs = 1100;rows[3].monotonicMs = 2100
  const g = codeGuardian(rows)
  expect(g.stages?.phonePreparation.milliseconds).toBe(1000)
  expect(g.stages?.outputToPreparation.milliseconds).toBeNull()
  expect(g.total.milliseconds).toBe(11280)
})
test("guardian stage joins refuse wrong output, run, session or clock and conflicting boundaries", () => {
  for (const patch of [{clockId: "boot2"}, {output_id: "other"}, {run_id: "code:other"}, {session_id: "code:other"}]) {
    const rows = guardianNativeCache();Object.assign(rows[3], patch)
    expect(codeGuardian(rows)?.stages?.phonePreparation.milliseconds ?? null).toBeNull()
  }
  const rows = guardianNativeCache();rows.push({...rows[2], monotonicMs: 5200})
  expect(codeGuardian(rows).stages?.phonePreparation.milliseconds).toBeNull()
  expect(codeGuardian(rows).total.milliseconds).toBe(11280)
  for (const patch of [{clockId: "boot2"}, {isAck: true}, {selectedAudioProgressMonotonicMs: 13000}]) {
    const rows = guardianNativeCache();Object.assign(rows[6], patch)
    expect(codeGuardian(rows).total.milliseconds).toBeNull()
  }
  const changed = guardianNativeCache().map(row => ({...row, output_id: "o2"}))
  expect(parseNativeCodeGuardians(JSON.stringify(changed), "code:pills", ["code:o1"]).guardians).toHaveLength(0)
})
test("zero player request sentinel is missing, not a huge guardian player duration", () => {
  const rows = guardianNativeCache();rows[6].speechRequestStartedMonotonicMs = 0
  expect(codeGuardian(rows).total.milliseconds).toBe(11280)
  expect(codeGuardian(rows).stages?.playerStart.milliseconds).toBeNull()
})
test("model guardian overlays immediately from native exact ids while preserving server intervals", () => {
  const raw = fixture()
  raw.guardian_traces = [{trace_id: "frame1", run_ids: ["r"], output_ids: ["o"], confirmation_event_ids: ["confirmed"],
    confirmations: [{event_id: "confirmed"}], frames: [], phone_output_stages: [],
    durations: {admission_to_dispatch_ms: 50, dispatch_to_first_public_text_ms: 2700},
    phone_end_to_end: {status: "missing_or_ambiguous_phone_boundaries"}, missing: ["phone_frame_marker", "phone_output_stages"]}]
  const data = parseConversationData(raw, "s")
  const rows = guardianNativeCache().map(row => ({...row, session_id: "s", run_id: "r", output_id: "o"}))
  const g = overlayNativeConversation(data, JSON.stringify(rows)).guardians[0]
  expect(g.total.milliseconds).toBe(11280)
  expect(g.stages?.phonePreparation.milliseconds).toBe(5900)
  expect(g.stages?.serverAdmission.milliseconds).toBe(50)
  expect(g.stages?.dispatchToFirstText.milliseconds).toBe(2700)
  expect(g.missing).not.toContain("phone_frame_marker")
  const mismatch = rows.map(row => ({...row, run_id: "other"}))
  expect(overlayNativeConversation(data, JSON.stringify(mismatch)).guardians[0].total.milliseconds).toBeNull()
})

test("a code output without its frame remains visible with missing total rather than disappearing", () => {
  const g = codeGuardian(guardianNativeCache().filter(row => row.event !== "target_frame_timing"))
  expect(g.id).toBe("code:o1")
  expect(g.total.milliseconds).toBeNull()
  expect(g.hasFrame).toBe(false)
  expect(g.hasPlayback).toBe(true)
  expect(g.stages?.phonePreparation.milliseconds).toBe(5900)
})

test("guardian frame stages use exact bound trace and same clock without summing overlapping preparation", () => {
  const rows = guardianNativeCache(), base = {...rows[0]}
  delete base.output_id
  for (const [event, monotonicMs] of [["guardian_clip_started", 1020], ["guardian_clip_completed", 1080],
    ["guardian_frame_submitted", 1100], ["guardian_confirmation_received", 4000]] as const) rows.push({...base, event, monotonicMs})
  const g = codeGuardian(rows)
  expect(g.stages?.frameToSubmit.milliseconds).toBe(100)
  expect(g.stages?.localClip.milliseconds).toBe(60)
  expect(g.stages?.confirmation.milliseconds).toBe(2900)
  expect(g.hasConfirmation).toBe(true)
  expect(g.total.milliseconds).toBe(11280)
  for (const patch of [{clockId: "other"}, {trace_id: "other"}, {run_id: "other"}]) {
    const changed = rows.map(row => row.event === "guardian_confirmation_received" ? {...row, ...patch} : row)
    expect(codeGuardian(changed).stages?.confirmation.milliseconds).toBeNull()
  }
})

test("confirmation HTTP receipt after playback is measured independently, never extends first playback total", () => {
  const rows = guardianNativeCache(), base = {...rows[0]}
  delete base.output_id
  rows.push({...base, event: "guardian_frame_submitted", monotonicMs: 1100},
    {...base, event: "guardian_confirmation_received", monotonicMs: 13000})
  const g = codeGuardian(rows)
  expect(g.total.milliseconds).toBe(11280)
  expect(g.stages?.confirmation.milliseconds).toBe(11900)
})

test("persisted model guardian frame stages require the explicit trace and run binding", () => {
  const raw = fixture()
  raw.guardian_traces = [{trace_id: "frame1", run_ids: ["r"], output_ids: ["o"], confirmation_event_ids: ["confirmed"],
    confirmations: [{event_id: "confirmed"}],
    frames: [{clock: "android_elapsed_realtime_ms", clock_id: "boot1", monotonic_ms: 100, run_id: "r", frame_timestamp_basis: "native_mark_on_js_callback_not_sensor_capture"}],
    frame_stages: [
      {clock: "android_elapsed_realtime_ms", clock_id: "boot1", monotonic_ms: 200, run_id: "r", trace_id: "frame1", stage: "guardian_frame_submitted"},
      {clock: "android_elapsed_realtime_ms", clock_id: "boot1", monotonic_ms: 1000, run_id: "r", trace_id: "frame1", stage: "guardian_confirmation_received"}],
    phone_output_stages: [], phone_end_to_end: {status: "missing_or_ambiguous_phone_boundaries"}}]
  const g = parseConversationData(raw, "s").guardians[0]
  expect(g.stages?.frameToSubmit.milliseconds).toBe(100)
  expect(g.stages?.confirmation.milliseconds).toBe(800)
  expect(g.total.milliseconds).toBeNull()
  const row = raw.guardian_traces[0] as {frame_stages: Array<Record<string, unknown>>}
  row.frame_stages[1].trace_id = "another"
  expect(parseConversationData(raw, "s").guardians[0].stages?.confirmation.milliseconds).toBeNull()
})

test("completed guardian preparation is visible before playback while total remains missing", () => {
  const g = codeGuardian(guardianNativeCache().filter(row => row.event !== "selected_audio_progress"))
  expect(g.total.milliseconds).toBeNull()
  expect(g.hasPlayback).toBe(false)
  expect(g.stages?.phonePreparation.milliseconds).toBe(5900)
  expect(g.stages?.playerStart.milliseconds).toBeNull()
})

test("historical persisted native frame marks without callback field preserve original same-clock timing", () => {
  const base = {clock: "android_elapsed_realtime_ms", clockId: "android_d3c126d7-92fa-408c-9dd6-644b20e602d0",
    session_id: "code:bg01fbdf30-pill-box-code", run_id: "code:utt_c69757000019"}
  const rows: Array<Record<string, unknown>> = [
    {...base, event: "target_frame_timing", monotonicMs: 114974318, wallTimeMs: 1792707868325,
      trace_id: "guardian_mvk3h0vm_1_1221", frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture"},
    {...base, event: "selected_audio_progress", monotonicMs: 114985598, wallTimeMs: 1792707873918,
      output_id: "utt_c69757000019", isAck: false, selectedAudioProgressMonotonicMs: 114985598, speechRequestStartedMonotonicMs: 114985077},
  ]
  const parse = () => parseNativeCodeGuardians(JSON.stringify(rows), String(base.session_id), [base.run_id]).guardians[0]
  expect(parse().total.milliseconds).toBe(11280)
  expect(parse().stages?.playerStart.milliseconds).toBe(521)
  expect(parse().stages?.phonePreparation.milliseconds).toBeNull()
  expect(parse().stages?.confirmation.milliseconds).toBeNull()
  rows[0].frameTimestampBasis = "unknown"
  expect(parse().total.milliseconds).toBeNull()
  rows[0].frameTimestampBasis = "native_mark_on_js_callback_not_sensor_capture"
  rows[0].frameCallbackMonotonicMs = -1
  expect(parse().total.milliseconds).toBeNull()
})
