import {expect, test} from "bun:test"
import type {RuntimeClient} from "../../../../aios/packages/runtime-client/src/client"
import {loadWorkbenchSession, parseWorkbenchAction, publicMessages} from "./workbench-data"

test("bridge accepts only four diagnostic actions and validates identifiers", () => {
  expect(parseWorkbenchAction('{"type":"refresh"}')).toEqual({type: "refresh"})
  expect(parseWorkbenchAction('{"type":"toggle-live"}')).toEqual({type: "toggle-live"})
  expect(parseWorkbenchAction('{"type":"select-run","runId":"r1"}')).toEqual({type: "select-run", runId: "r1"})
  for (const raw of ['{"type":"speak"}', '{"type":"select-session","sessionId":"../token"}', 'null', '[]', 'x'.repeat(1001)]) expect(parseWorkbenchAction(raw)).toBeNull()
})
test("history copies only public text of the requested session", () => {
  const rows = [{session_id: "s", role: "user", run_id: "r", content_parts: [{type: "text", text: "hello"}, {type: "image", payload_ref: "PRIVATE"}]},
    {session_id: "other", role: "assistant", run_id: "x", content_parts: [{type: "text", text: "PRIVATE"}]}]
  expect(publicMessages(rows as never, "s")).toEqual([{role: "user", runId: "r", text: "hello"}])
})
test("reads one selected run; never reads all-session events or mutates focus", async () => {
  const calls: string[] = []
  const client = {
    sessions: {get: async (id: string) => {calls.push(`get:${id}`);return {session_id: id, runs: [{session_id: id, run_id: "r1", status: "completed"}, {session_id: id, run_id: "r2", status: "running"}]}},
      history: async () => [], events: () => {throw new Error("all-session scan forbidden")}},
    runs: {events: async (id: string) => {calls.push(`events:${id}`); return []}},
  }
  const result = await loadWorkbenchSession(client as unknown as Pick<RuntimeClient, "sessions" | "runs">, "s", "r1")
  expect(calls).toEqual(["get:s", "events:r1"])
  expect(result.selectedRunId).toBe("r1")
  expect(result.traces).toHaveLength(2)
})

test("native code diagnostics avoid Runtime session requests and cannot pretend to be a real run", async () => {
  const base = {clock: "android_elapsed_realtime_ms", clockGeneration: 0, pid: 2, session_id: "code:pills", run_id: "code:o1"}
  const raw = JSON.stringify([{...base, event: "target_frame_timing", monotonicMs: 1000, frameCallbackMonotonicMs: 1000,
    frameTimestampBasis: "native_mark_on_js_callback_not_sensor_capture", trace_id: "f1"},
    {...base, event: "selected_audio_progress", monotonicMs: 2000, selectedAudioProgressMonotonicMs: 2000, isAck: false, output_id: "o1"}])
  const client = {sessions: {get: () => {throw new Error("not a Runtime session")}}, runs: {}} as unknown as Pick<RuntimeClient, "sessions" | "runs">
  const result = await loadWorkbenchSession(client, "code:pills", null, raw)
  expect(result.traces[0].endToEnd?.durationMs).toBe(1000)
  expect(result.traces[0].runId).toBe("code:o1")
  expect(result.messages[0].text).toContain("不是 Runtime run")
})
