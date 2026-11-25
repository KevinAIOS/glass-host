import {expect, test} from "bun:test"
import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"
import {leavesOf, validateIdRequest, validatePauseRequest, validateSignalReading, validateStreamRequest, validateSubscription, validateSubscriptionEvent} from "./validate"
import {SIGNAL_CATALOG, SIGNAL_OPERATORS, categoryMatches, signalById} from "./signals/catalog"

const fixtures = new URL("./fixtures/", import.meta.url).pathname
const load = (...parts: string[]) => JSON.parse(readFileSync(join(fixtures, ...parts), "utf8")) as unknown
const list = (...parts: string[]) => readdirSync(join(fixtures, ...parts)).filter(name => name.endsWith(".json"))

const validators = {
  subscription: validateSubscription,
  stream_request: validateStreamRequest,
  reading: validateSignalReading,
  event: validateSubscriptionEvent,
  pause: validatePauseRequest,
  id_request: validateIdRequest,
} as const

for (const [kind, validate] of Object.entries(validators)) {
  const root = kind === "pause" || kind === "id_request" ? "control" : "perception"
  for (const name of list(`${root}-valid`, kind)) {
    test(`contract fixture ${kind}/${name} is accepted`, () => {
      const result = validate(load(`${root}-valid`, kind, name))
      expect(result.ok).toBe(true)
    })
  }
  let invalid: string[] = []
  try {invalid = list(`${root}-invalid`, kind)} catch { /* no invalid fixtures for this kind */ }
  for (const name of invalid) {
    test(`contract fixture ${kind}/${name} is rejected`, () => {
      const result = validate(load(`${root}-invalid`, kind, name))
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code.startsWith("aios.error.")).toBe(true)
    })
  }
}

test("the embedded signal catalog matches the contract file", () => {
  const contract = load("signals.catalog.json") as {operators: typeof SIGNAL_OPERATORS; signals: Array<Record<string, unknown>>}
  expect(SIGNAL_OPERATORS).toEqual(contract.operators)
  expect(SIGNAL_CATALOG.map(s => s.id)).toEqual(contract.signals.map(s => s.id as string))
  for (const signal of contract.signals) {
    const mine = signalById(signal.id as string)!
    expect(mine.type as string).toBe(signal.type as string)
    expect(mine.permission as string | null).toBe(signal.permission as string | null)
    expect(mine.values ?? undefined).toEqual((signal.values as string[] | undefined) ?? undefined)
    expect(Object.keys(mine.params ?? {})).toEqual(Object.keys((signal.params as object | undefined) ?? {}))
  }
  expect(SIGNAL_CATALOG).toHaveLength(25)
})

test("errors name the failing condition and the right code", () => {
  const wrongOperator = validateSubscription({schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {all: [
    {signal: "phone.in_call", op: "is", value: true},
    {signal: "weather.temperature", op: "eq", value: "cold"}]}}})
  expect(wrongOperator).toMatchObject({ok: false, error: {code: "aios.error.invalid_condition", path: "when.expr.all[1]"}})
  const unknown = validateSubscription({schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {signal: "head.dwell_time", op: "gt", value: 3}}})
  expect(unknown).toMatchObject({ok: false, error: {code: "aios.error.unknown_signal", path: "when.expr.signal"}})
  const tooMany = validateSubscription({schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {any: Array.from({length: 9}, () => ({signal: "phone.in_call", op: "is", value: true}))}}})
  expect(tooMany).toMatchObject({ok: false, error: {code: "aios.error.invalid_payload"}})
  const nineLeaves = validateSubscription({schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {all: [
    {any: Array.from({length: 5}, () => ({signal: "phone.in_call", op: "is", value: true}))},
    {any: Array.from({length: 4}, () => ({signal: "phone.in_call", op: "is", value: true}))}]}}})
  expect(nineLeaves).toMatchObject({ok: false, error: {code: "aios.error.invalid_condition", path: "when.expr"}})
  expect(validateStreamRequest({schema_version: "v1alpha", source: "video", video: {fps: 3}})).toMatchObject({ok: false, error: {path: "video.fps"}})
  expect(validateStreamRequest({schema_version: "v1alpha", source: "video", audio: {}})).toMatchObject({ok: false, error: {path: "audio"}})
  expect(validateStreamRequest({schema_version: "v1alpha", source: "audio"})).toEqual({ok: true, value: {schema_version: "v1alpha", source: "audio"}})
  expect(validatePauseRequest({schema_version: "v1alpha", subscription_id: "a", for_ms: 10})).toMatchObject({ok: false, error: {path: "for_ms"}})
})

test("helpers: leaves and hierarchical categories", () => {
  const sub = validateSubscription(load("perception-valid", "subscription", "cold-evening.json"))
  expect(sub.ok).toBe(true)
  if (sub.ok && sub.value.when.kind === "signal") expect(leavesOf(sub.value.when.expr).map(l => l.signal)).toEqual(["weather.temperature", "time.local", "place.saved"])
  const place = signalById("place.category")!
  expect(categoryMatches(place, "shopping.supermarket", "shopping")).toBe(true)
  expect(categoryMatches(place, "shopping", "shopping.supermarket")).toBe(false)
  expect(categoryMatches(signalById("place.saved")!, "home.x", "home")).toBe(false)
})
