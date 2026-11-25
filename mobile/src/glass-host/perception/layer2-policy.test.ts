// Uses the jest-compatible globals so it runs under both `jest` and `bun test`.
import {
  applyVerdicts, BLIND_WINDOWS, EXPLORE_PER_HOUR, initialState, markSubmitted, parseConfig, parseVerdicts, periodMs, reconcile,
  REVIEW_MS, review, settleFailure, step, THRESHOLD_FLOOR,
  type Layer2Condition, type Layer2Config, type Layer2States, type Score,
} from "./layer2-policy"

const tiers = {safety: 2.5, reminder: 3.5, chat: 3.25}
const cond = (key: string, extra: Partial<Layer2Condition> = {}): Layer2Condition => ({
  key, phrases_en: ["opening the fridge door"], tier: "reminder", shape: "instant",
  suppress_ms: 10_000, interval_ms: 1000, reset_ms: 500, target_per_10min: 7, ...extra,
})
const config = (conditions: Layer2Condition[], extra: Partial<Layer2Config> = {}): Layer2Config =>
  ({version: "v1", enabled: true, fps: 4, explore_rate: 0, conditions, ...extra})
const never = () => 0.999999
const z = (value: number): Score => ({raw: value / 100, z: value})

function run(states: Layer2States, cfg: Layer2Config, scores: Record<string, Score>, now: number, random = never, expectedFrames = 2400) {
  return step(states, {config: cfg, scores, now, expectedFrames, random})
}

describe("parseConfig", () => {
  test("accepts the contract example and drops malformed conditions", () => {
    const parsed = parseConfig({version: "abc", enabled: true, fps: 4, explore_rate: 0.07, conditions: [
      {key: "o/s", phrases_en: ["opening the fridge door", ""], tier: "reminder", shape: "instant", suppress_ms: 10000, interval_ms: 1000, reset_ms: 500, target_per_10min: 7},
      {key: "o/bad-tier", phrases_en: ["x"], tier: "urgent"},
      {key: "o/no-phrases", phrases_en: [], tier: "chat"},
      {key: "o/s", phrases_en: ["duplicate"], tier: "chat"},
    ]})
    expect(parsed?.conditions.map(c => c.key)).toEqual(["o/s"])
    expect(parsed?.conditions[0].phrases_en).toEqual(["opening the fridge door"])
    expect(parsed?.explore_rate).toBe(0.07)
  })
  test("rejects a bad envelope and defaults missing timings", () => {
    expect(parseConfig({enabled: true, conditions: []})).toBeNull()
    expect(parseConfig(null)).toBeNull()
    const parsed = parseConfig({version: "v", enabled: true, conditions: [{key: "k", phrases_en: ["a"], tier: "safety"}]})!
    expect(parsed.fps).toBe(4)
    expect(parsed.conditions[0]).toMatchObject({interval_ms: 1000, reset_ms: 500, suppress_ms: 10_000, shape: "instant"})
  })
})

describe("submission rule", () => {
  test("submits when z crosses the tier threshold, then respects the interval and the single in-flight request", () => {
    const cfg = config([cond("a")])
    let states = reconcile({}, cfg, tiers, 0)
    let r = run(states, cfg, {a: z(3.4)}, 0)
    expect(r.candidates).toEqual([])
    r = run(r.states, cfg, {a: z(3.6)}, 250)
    expect(r.candidates).toEqual([{key: "a", z: 3.6, raw: z(3.6).raw, explore: false, p_submit: 1}])
    states = markSubmitted(r.states, r.candidates, 250)
    // In flight: nothing more for this condition.
    expect(run(states, cfg, {a: z(5)}, 1500).candidates).toEqual([])
    states = applyVerdicts(states, ["a"], [{key: "a", verdict: "no"}], 1600)
    // Interval from the last submission (250) has passed; not awake after "no".
    expect(run(states, cfg, {a: z(5)}, 1250).candidates).toHaveLength(1)
    expect(run(states, cfg, {a: z(5)}, 1249).candidates).toHaveLength(0)
  })

  test("several crossing conditions in one frame go out together", () => {
    const cfg = config([cond("a"), cond("b", {tier: "safety"}), cond("c", {tier: "chat"})])
    const r = run(reconcile({}, cfg, tiers, 0), cfg, {a: z(3.6), b: z(2.6), c: z(3.0)}, 0)
    expect(r.candidates.map(c => c.key)).toEqual(["a", "b"])
  })

  test("a yes wakes the condition; it resets after reset_ms under the line", () => {
    const cfg = config([cond("a")])
    let states = markSubmitted(reconcile({}, cfg, tiers, 0), [{key: "a", z: 4, raw: 0, explore: false, p_submit: 1}], 0)
    states = applyVerdicts(states, ["a"], [{key: "a", verdict: "yes"}], 1000)
    expect(states.a.awake).toEqual({since: 1000, lastAbove: 1000})
    // Still above: stays awake, no submission.
    let r = run(states, cfg, {a: z(4)}, 1300)
    expect(r.candidates).toEqual([])
    expect(r.states.a.awake?.lastAbove).toBe(1300)
    // Below for <= reset_ms: still awake.
    r = run(r.states, cfg, {a: z(1)}, 1800)
    expect(r.states.a.awake).not.toBeNull()
    // Below for > reset_ms: reset; the same frame may not submit (score is below), the next crossing does.
    r = run(r.states, cfg, {a: z(1)}, 1801)
    expect(r.states.a.awake).toBeNull()
    expect(run(r.states, cfg, {a: z(4)}, 2100).candidates).toHaveLength(1)
  })

  test("awake ends after suppress_ms even while the score stays high", () => {
    const cfg = config([cond("a", {suppress_ms: 3000})])
    let states = applyVerdicts(markSubmitted(reconcile({}, cfg, tiers, 0), [{key: "a", z: 4, raw: 0, explore: false, p_submit: 1}], 0), ["a"], [{key: "a", verdict: "yes"}], 0)
    let t = 0
    for (; t < 3000; t += 250) {
      const r = run(states, cfg, {a: z(4)}, t)
      expect(r.candidates).toEqual([])
      states = r.states
    }
    expect(run(states, cfg, {a: z(4)}, 3000).candidates).toHaveLength(1)
  })

  test("transport failure frees the condition; verdicts for unsent keys are ignored", () => {
    const cfg = config([cond("a"), cond("b")])
    let states = markSubmitted(reconcile({}, cfg, tiers, 0), [{key: "a", z: 4, raw: 0, explore: false, p_submit: 1}], 0)
    expect(states.a.inFlight).toBe(true)
    expect(settleFailure(states, ["a"]).a.inFlight).toBe(false)
    states = applyVerdicts(states, ["a"], [{key: "b", verdict: "yes"}], 10)
    expect(states.b.awake).toBeNull()
    expect(states.a.inFlight).toBe(false)
  })
})

describe("threshold guard", () => {
  const fullWindow = 2400

  test("lowers 0.25 per under-target 10-minute window, never below 1.5, never raises", () => {
    const c = cond("a", {tier: "safety", target_per_10min: 7})
    let s = {...initialState("safety", tiers, 0), windowFrames: fullWindow}
    s = review(s, c, REVIEW_MS, fullWindow)
    expect(s.threshold).toBeCloseTo(2.25)
    s = review({...s, windowFrames: fullWindow}, c, 2 * REVIEW_MS, fullWindow)
    expect(s.threshold).toBeCloseTo(2.0)
    for (let k = 3; k < 10; k++) s = review({...s, windowFrames: fullWindow}, c, k * REVIEW_MS, fullWindow)
    expect(s.threshold).toBe(THRESHOLD_FLOOR)
    // Plenty of submissions: no raise.
    s = review({...s, windowFrames: fullWindow, windowSubmits: 100}, c, 10 * REVIEW_MS, fullWindow)
    expect(s.threshold).toBe(THRESHOLD_FLOOR)
  })

  test("does not lower when the target is met, before 10 minutes, or without enough scored frames", () => {
    const c = cond("a", {target_per_10min: 7})
    const base = initialState("reminder", tiers, 0)
    expect(review({...base, windowFrames: fullWindow, windowSubmits: 7}, c, REVIEW_MS, fullWindow).threshold).toBe(3.5)
    expect(review({...base, windowFrames: fullWindow}, c, REVIEW_MS - 1, fullWindow).threshold).toBe(3.5)
    expect(review({...base, windowFrames: 100}, c, REVIEW_MS, fullWindow).threshold).toBe(3.5)
  })

  test("runs inside step and only counts ranked submissions toward the target", () => {
    const cfg = config([cond("a", {target_per_10min: 1})])
    let states = reconcile({}, cfg, tiers, 0)
    states = markSubmitted(states, [{key: "a", z: 0, raw: 0, explore: true, p_submit: 0.001}], 10)
    states = {a: {...states.a, inFlight: false, windowFrames: fullWindow}}
    const r = run(states, cfg, {a: z(0)}, REVIEW_MS, never, fullWindow)
    expect(r.states.a.threshold).toBeCloseTo(3.25)
  })
})

describe("blind", () => {
  const fullWindow = 2400
  const atFloor = (submits: number) => ({...initialState("reminder", tiers, 0), threshold: THRESHOLD_FLOOR, windowFrames: fullWindow, windowSubmits: submits})

  test("30 minutes at the floor with under half the target → blind; recovery clears it", () => {
    const c = cond("a", {target_per_10min: 6})
    let s = atFloor(2)
    for (let k = 1; k <= BLIND_WINDOWS; k++) {
      expect(s.blind).toBe(false)
      s = review({...s, windowFrames: fullWindow, windowSubmits: 2}, c, k * REVIEW_MS, fullWindow)
    }
    // 6 submissions in 30 min < half of 18.
    expect(s.blind).toBe(true)
    for (let k = BLIND_WINDOWS + 1; k <= 2 * BLIND_WINDOWS; k++) s = review({...s, windowFrames: fullWindow, windowSubmits: 4}, c, k * REVIEW_MS, fullWindow)
    expect(s.blind).toBe(false)
  })

  test("not blind while the threshold was still above the floor in the window", () => {
    const c = cond("a", {tier: "safety", target_per_10min: 6})
    let s = {...initialState("safety", tiers, 0), threshold: 1.75, windowFrames: fullWindow}
    for (let k = 1; k <= BLIND_WINDOWS; k++) s = review({...s, windowFrames: fullWindow}, c, k * REVIEW_MS, fullWindow)
    expect(s.threshold).toBe(THRESHOLD_FLOOR)
    expect(s.blind).toBe(false) // the first of the three windows started above the floor
    s = review({...s, windowFrames: fullWindow}, c, 4 * REVIEW_MS, fullWindow)
    expect(s.blind).toBe(true)
  })

  test("step reports the blind list and when it changed", () => {
    const cfg = config([cond("a", {target_per_10min: 6}), cond("b")])
    let states: Layer2States = reconcile({}, cfg, tiers, 0)
    states = {...states, a: {...states.a, threshold: THRESHOLD_FLOOR, history: [
      {submits: 0, frames: fullWindow, covered: true, atFloor: true}, {submits: 0, frames: fullWindow, covered: true, atFloor: true}]}}
    states.a.windowFrames = fullWindow
    const r = run(states, cfg, {a: z(0), b: z(0)}, REVIEW_MS, never, fullWindow)
    expect(r.blind).toEqual(["a"])
    expect(r.blindChanged).toBe(true)
    expect(run(r.states, cfg, {a: z(0), b: z(0)}, REVIEW_MS + 250, never, fullWindow).blindChanged).toBe(false)
  })
})

describe("exploration", () => {
  test("with probability explore_rate × 0.02 picks one random scored condition regardless of score", () => {
    const cfg = config([cond("a"), cond("b")], {explore_rate: 0.07})
    const states = reconcile({}, cfg, tiers, 0)
    const draws = [0.0013, 0.75]
    const r = run(states, cfg, {a: z(-2), b: z(-1)}, 0, () => draws.shift()!)
    expect(r.candidates).toEqual([{key: "b", z: -1, raw: z(-1).raw, explore: true, p_submit: 0.07 * 0.02 / 2}])
    // Above the probability: nothing.
    expect(run(states, cfg, {a: z(-2), b: z(-1)}, 0, () => 0.0015).candidates).toEqual([])
  })

  test("never duplicates a ranked candidate and stops at 6 per condition per hour", () => {
    const cfg = config([cond("a")], {explore_rate: 1})
    let states = reconcile({}, cfg, tiers, 0)
    // Crossing already: the only condition is taken, so no exploration pick.
    expect(run(states, cfg, {a: z(9)}, 0, () => 0).candidates).toEqual([{key: "a", z: 9, raw: z(9).raw, explore: false, p_submit: 1}])
    for (let k = 0; k < EXPLORE_PER_HOUR; k++) {
      const r = run(states, cfg, {a: z(0)}, k * 1000, () => 0)
      expect(r.candidates).toHaveLength(1)
      states = settleFailure(markSubmitted(r.states, r.candidates, k * 1000), ["a"])
    }
    expect(run(states, cfg, {a: z(0)}, 10_000, () => 0).candidates).toEqual([])
    // An hour after the first one, a slot frees up.
    expect(run(states, cfg, {a: z(0)}, 3_600_000, () => 0).candidates).toHaveLength(1)
  })
})

describe("config changes", () => {
  test("a kept condition keeps its lowered threshold; re-tiered or new ones start fresh; removed ones go", () => {
    const first = config([cond("a"), cond("b"), cond("gone")])
    let states = reconcile({}, first, tiers, 0)
    states = {...states, a: {...states.a, threshold: 2.75}, b: {...states.b, threshold: 2.75}}
    const second = config([cond("a"), cond("b", {tier: "safety"}), cond("new", {tier: "chat"})], {version: "v2"})
    const next = reconcile(states, second, tiers, 5)
    expect(next.a.threshold).toBe(2.75)
    expect(next.b.threshold).toBe(2.5)
    expect(next.new.threshold).toBe(3.25)
    expect(next.gone).toBeUndefined()
  })
})

test("parseVerdicts keeps only known verdicts", () => {
  expect(parseVerdicts({results: [{key: "a", verdict: "yes", woke: true}, {key: "b", verdict: "maybe"}, {verdict: "no"}, {key: "c", verdict: "skipped"}]}))
    .toEqual([{key: "a", verdict: "yes"}, {key: "c", verdict: "skipped"}])
  expect(parseVerdicts({})).toEqual([])
})

test("periodMs: 4 fps when the glasses allow it, 2 fps otherwise, never under 250 ms", () => {
  expect(periodMs(4, 24)).toBe(250)
  expect(periodMs(4, 2)).toBe(500)
  expect(periodMs(10, 24)).toBe(250)
  expect(periodMs(1, 24)).toBe(1000)
})

test("stream confirmation capability accepts literal true only", () => {
  const cfg = config([cond("a")])
  expect(parseConfig({...cfg, stream_confirmations: true})?.stream_confirmations).toBe(true)
  for (const value of [false, undefined, "true", 1])
    expect(parseConfig({...cfg, stream_confirmations: value})?.stream_confirmations).toBeUndefined()
})

test("same captured frame cannot count twice even after pending confirmation or a failed request", () => {
  const cfg = config([cond("a", {shape: "state", interval_ms: 250})], {stream_confirmations: true})
  let states = reconcile({}, cfg, tiers, 0)
  const next = (now: number, capturedAt: number) => step(states, {config: cfg, scores: {a: z(4)}, now, capturedAt, expectedFrames: 2400, random: never})
  const first = next(1000, 1000)
  states = markSubmitted(first.states, first.candidates, 1000, 1000)
  expect(next(1500, 1000).candidates).toHaveLength(0)
  states = applyVerdicts(states, ["a"], [{key: "a", verdict: "yes", pending_confirmation: true}], 1500)
  expect(next(1750, 1000).candidates).toHaveLength(0)
  const second = next(1750, 1250)
  states = markSubmitted(second.states, second.candidates, 1750, 1250)
  states = settleFailure(states, ["a"])
  expect(next(2000, 1250).candidates).toHaveLength(0)
  expect(next(2000, 1500).candidates).toHaveLength(1)
})

test("pending metadata parsing is strict and ordinary yes still wakes", () => {
  expect(parseVerdicts({results: [{key: "a", verdict: "yes", pending_confirmation: true}, {key: "b", verdict: "yes", pending_confirmation: "true"}]}))
    .toEqual([{key: "a", verdict: "yes", pending_confirmation: true}, {key: "b", verdict: "yes"}])
})


test("registration revisions reset runtime gating but preserve learned calibration", () => {
  const first = config([cond("o/cup", {revision: "one"})])
  let states = reconcile({}, first, tiers, 1000)
  states["o/cup"] = {...states["o/cup"], threshold: 2, awake: {since: 1000, lastAbove: 1000},
    pendingRequests: 2, inFlight: true, lastSubmitAt: 1000, lastSubmittedFrame: 1000}
  expect(reconcile(states, first, tiers, 1100)["o/cup"]).toBe(states["o/cup"])
  const next = reconcile(states, config([cond("o/cup", {revision: "two"})]), tiers, 1100)["o/cup"]
  expect(next.threshold).toBe(2)
  expect(next.awake).toBeNull()
  expect(next.pendingRequests).toBe(0)
  expect(next.lastSubmitAt).toBe(-Infinity)
  expect(next.lastSubmittedFrame).toBeUndefined()
  expect(parseConfig(config([cond("o/cup", {revision: "two"})]))?.conditions[0].revision).toBe("two")
})
