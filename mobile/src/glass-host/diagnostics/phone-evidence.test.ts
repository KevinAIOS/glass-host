import {parsePhoneEvidence} from "./phone-evidence"
import {projectRealtimeTraces} from "./realtime-trace"

const known = [{output_id: "out1", run_id: "r1", session_id: "s1"}]
const proof = (over: Record<string, unknown> = {}) => ({event: "first_content_head_advanced", clock: "android_elapsed_realtime_ms",
  monotonicMs: 1500, pid: 123, generation: 2, speechRequestStartedMonotonicMs: 1000,
  firstContentHeadAdvancedMonotonicMs: 1400, ...over})
const parse = (rows: unknown[], outputs = known) => parsePhoneEvidence(JSON.stringify(rows), "s1", outputs)

describe("read-only native phone evidence", () => {
  it("rejects malformed, oversized or unsupported snapshots and accepts old APK absence", () => {
    for (const raw of ["", "{", "null", "42", '"secret"', "{}", '{"events":"wrong"}', " ".repeat(2_000_001)])
      expect(parsePhoneEvidence(raw, "s1", known)).toEqual([])
    const oldApk: {getRuntimeVoiceTimings?: () => string} = {}
    expect(parsePhoneEvidence(oldApk.getRuntimeVoiceTimings?.() ?? "", "s1", known)).toEqual([])
    expect(parsePhoneEvidence(JSON.stringify({events: [proof()]}), "s1", known)).toHaveLength(3)
  })
  it("associates a run only with an exact output id in the same session", () => {
    const matched = parse([proof({output_id: "out1", isAck: false})])
    expect(matched.map(event => event.runId)).toEqual(["r1", "r1", "r1"])
    expect(matched[0].audioRole).toBe("body")
    expect(matched.every(event => event.physicalPlayback === false)).toBe(true)
    const camel = parse([proof({outputId: "out1"})])
    expect(camel[0].runId).toBe("r1")
    const mismatched = parse([proof({output_id: "out1", session_id: "other", isAck: false})])
    expect(mismatched).toEqual([])
  })
  it("never guesses from playbackToken, trace time, raw run id or an unmatched output", () => {
    for (const extras of [{playbackToken: "out1", run_id: "r1"}, {output_id: "unknown"}, {traceId: "out1"}]) {
      const timings = parse([proof({...extras, isAck: false})])
      expect(timings[0].runId).toBeNull()
      expect(timings[0].audioRole).toBeUndefined()
      const [run] = projectRealtimeTraces([], [], {localTimings: timings})
      expect(run.runId).toBeNull()
      expect(run.audio.status).toBe("unassociated")
      expect(run.audio.firstBody).toBeNull()
      expect(run.phases[0].durationMs).toBe(400)
    }
  })
  it("does not pick a run from ambiguous known-output mappings", () => {
    const timings = parse([proof({output_id: "out1"})], [...known, {...known[0], run_id: "r2"}])
    expect(timings[0].runId).toBeNull()
  })
  it("copies only clock/event/explicit ack and safe association metadata", () => {
    const timings = parse([proof({output_id: "out1", isAck: true, playbackToken: "sk-sensitive", text: "sensitive",
      route: {address: "sensitive"}, api_key: "sensitive", private_thought: "sensitive", endpoint: "https://sensitive"})])
    expect(timings[0]).toMatchObject({stage: "first_content_head_advanced", audioRole: "ack", physicalPlayback: false})
    expect(JSON.stringify(timings)).not.toContain("sensitive")
    expect(JSON.stringify(timings)).not.toContain("out1")
    expect(JSON.stringify(timings)).not.toContain("playbackToken")
  })
  it("requires explicit same-process Android clocks and preserves separate generations", () => {
    const rows = [proof({clock: "server"}), proof({clock: "phone_monotonic"}), proof({pid: undefined}),
      proof({pid: -1}), proof({monotonicMs: NaN}), proof({generation: -1}),
      proof({pid: 1, generation: 1}), proof({pid: 2, generation: 1}), proof({pid: 1, generation: 2})]
    const timings = parse(rows)
    expect(timings).toHaveLength(9)
    const [run] = projectRealtimeTraces([], [], {localTimings: timings})
    expect(run.phases).toHaveLength(3)
    expect(run.phases.every(phase => phase.durationMs === 400)).toBe(true)
    expect(new Set(run.phases.map(phase => phase.id)).size).toBe(3)
  })
  it("uses diagnosis generation zero for missing native generation without pairing different operations", () => {
    const timings = parse([proof({generation: undefined}), proof({generation: undefined, monotonicMs: 2500,
      speechRequestStartedMonotonicMs: 2000, firstContentHeadAdvancedMonotonicMs: 2200})])
    expect(timings.every(event => event.point.generation === 0)).toBe(true)
    const [run] = projectRealtimeTraces([], [], {localTimings: timings})
    expect(run.phases.map(phase => phase.durationMs)).toEqual([400, 200])
  })
  it("does not pair fields between rows or fabricate a valid interval from unset/reversed/future times", () => {
    const rows = [proof({speechRequestStartedMonotonicMs: 0}), proof({firstContentHeadAdvancedMonotonicMs: 0}),
      proof({speechRequestStartedMonotonicMs: 1450}), proof({firstContentHeadAdvancedMonotonicMs: 1600})]
    const timings = parse(rows)
    expect(timings).toHaveLength(4)
    expect(timings.every(event => event.phase === "received")).toBe(true)
    const [run] = projectRealtimeTraces([], [], {localTimings: timings})
    expect(run.phases.every(phase => phase.durationMs === null)).toBe(true)
  })
  it("bounds parsing to the expanded native snapshot and deduplicates exact replays", () => {
    const rows = Array.from({length: 550}, (_, index) => proof({monotonicMs: 2000 + index}))
    expect(parse(rows)).toHaveLength(512 * 3)
    expect(parse([proof(), proof()])).toHaveLength(3)
    expect(parse([proof({event: "sk-sensitive"})])).toHaveLength(0)
  })
})
