import {expect, test} from "bun:test"
import {codeAudioTrace, guardianTraceIds} from "./guardian-trace"
test("host diagnostic identity copies only bounded causal ids", () => {
  expect(guardianTraceIds({trace_ids: ["f1", "f1", "../bad", 1], text: "secret"})).toEqual(["f1"])
  expect(codeAudioTrace("pills", "out1", {trace_ids: ["f1"], arbitrary: "PRIVATE"})).toEqual({
    sessionId: "code:pills", runId: "code:out1", outputId: "out1", traceIds: ["f1"]})
  expect(codeAudioTrace("pills", "out1", undefined)).toBeUndefined()
})
