import {expect, test} from "bun:test"
import {parseEndToEndTimings} from "./end-to-end"
const base = {clock: "android_elapsed_realtime_ms", clockGeneration: 0, generation: 7, pid: 10, session_id: "s", run_id: "r"}
const input = {...base, event: "utterance_final_timing", monotonicMs: 1800, utteranceId: "voice_7_1", lastSpeechChunkReadCompletedMonotonicMs: 1000,
  endpointDecisionMonotonicMs: 1400, speechEndBasis: "last_vad_positive_chunk_read_completion"}
const head = {...base, event: "segment_content_head_advanced", monotonicMs: 3000, segmentContentHeadAdvancedMonotonicMs: 2950, output_id: "o", isAck: false}
const parse = (rows: unknown[]) => parseEndToEndTimings(JSON.stringify(rows), "s", ["r"])
test("same native clock gives input to body software playback, including endpoint waiting", () => {
  const result = parse([head, input]).get("r")!
  expect(result.durationMs).toBe(1950)
  expect(result.endpointMs).toBe(400)
  expect(result.playback).toBe("software_content_head")
  expect(result.outputId).toBe("o")
})
test("ack does not end the measurement, later body on shared track does", () => {
  expect(parse([input, {...head, isAck: true, segmentContentHeadAdvancedMonotonicMs: 1900}, head]).get("r")?.durationMs).toBe(1950)
  expect(parse([input, {...head, isAck: true}]).size).toBe(0)
})
test("cannot join different accounts, runs, clocks or process lifetimes", () => {
  for (const patch of [{session_id: "other"}, {run_id: "other"}, {pid: 11}, {clockGeneration: 1}, {clockGeneration: undefined}, {clock: "wall"}])
    expect(parse([input, {...head, ...patch}]).size).toBe(0)
})
test("rejects ambiguous starts, reversed endpoints and false zero timings", () => {
  expect(parse([input, {...input, utteranceId: "voice_7_2"}, head]).size).toBe(0)
  expect(parse([input, {...input, lastSpeechChunkReadCompletedMonotonicMs: 1100}, head]).size).toBe(0)
  for (const patch of [{lastSpeechChunkReadCompletedMonotonicMs: 0}, {endpointDecisionMonotonicMs: 999}, {endpointDecisionMonotonicMs: 1900}])
    expect(parse([{...input, ...patch}, head]).size).toBe(0)
  expect(parse([input, {...head, segmentContentHeadAdvancedMonotonicMs: 999}]).size).toBe(0)
})
test("duplicates are safe; malformed snapshots and unknown starts stay missing", () => {
  expect(parse([input, input, head, head]).get("r")?.durationMs).toBe(1950)
  expect(parseEndToEndTimings("broken", "s", ["r"]).size).toBe(0)
  expect(parse([head]).size).toBe(0)
  expect(parse([{...input, speechEndBasis: "asr_final"}, head]).size).toBe(0)
})

test("target-frame marker and code MediaPlayer progress remain in a separate diagnostic group", () => {
  const frame = {...base, event: "target_frame_timing", monotonicMs: 1000, frameCallbackMonotonicMs: 990,
    frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture", trace_id: "frame-1", session_id: "code:pills", run_id: "code:o1"}
  const audio = {...base, event: "selected_audio_progress", monotonicMs: 2900, selectedAudioProgressMonotonicMs: 2890,
    session_id: "code:pills", run_id: "code:o1", output_id: "o1", isAck: false}
  const result = parseEndToEndTimings(JSON.stringify([frame, audio]), "code:pills", ["code:o1"]).get("code:o1")!
  expect(result.durationMs).toBe(1900)
  expect(result.inputKind).toBe("target_frame")
  expect(result.playback).toBe("media_player_progress")
  expect(result.endpointMs).toBeNull()
})
test("multiple consumed frames select earliest causal marker, never an unrelated earlier frame", () => {
  const frame = {...base, event: "target_frame_timing", monotonicMs: 1800, frameCallbackMonotonicMs: 1100,
    frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture", trace_id: "frame-1"}
  const result = parse([frame, {...frame, trace_id: "frame-2", frameCallbackMonotonicMs: 1400},
    {...frame, run_id: "other", frameCallbackMonotonicMs: 100}, head]).get("r")!
  expect(result.inputId).toBe("frame-1")
  expect(result.durationMs).toBe(1850)
  expect(parse([{...frame, frameTimestampBasis: "wall_clock"}, head]).size).toBe(0)
})
