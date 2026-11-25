import {expect, test} from "bun:test"
import {guardianReadBatch} from "./guardian-session-selection"

const start = {priority: 0, history: 0}
test("stopped sessions are discovered without activity or a guardian title", () => {
  const first = guardianReadBatch("chat", ["live"], ["chat", "stopped", "older"], start)
  expect(first.ids).toEqual(["chat", "stopped"])
  const second = guardianReadBatch("chat", ["live"], ["chat", "stopped", "older"], first.cursor)
  expect(second.ids).toEqual(["live", "older"])
  expect(second.candidates).toContain("stopped")
})
test("priority remains fresh while a hundred-session account makes bounded discovery progress", () => {
  const sessions = Array.from({length: 150}, (_, i) => `s${i}`)
  let cursor = start
  const seen = new Set<string>()
  for (let i = 0; i < 98; i++) {
    const batch = guardianReadBatch("selected", ["active"], sessions, cursor)
    expect(batch.candidates).toHaveLength(100)
    expect(batch.ids).toHaveLength(2)
    expect(batch.ids[0]).toBe(i % 2 ? "active" : "selected")
    seen.add(batch.ids[1]);cursor = batch.cursor
  }
  expect(seen.size).toBe(98)
})
test("empty, duplicate, code and invalid ids do not cause reads or duplicate requests", () => {
  expect(guardianReadBatch(null, [], [], start).ids).toEqual([])
  const batch = guardianReadBatch("one", ["one", "code:local", "../private"], ["one", "two", "code:local", ""], start)
  expect(batch.candidates).toEqual(["one", "two"])
  expect(batch.ids).toEqual(["one", "two"])
  expect(guardianReadBatch(null, [], ["one"], start).ids).toEqual(["one"])
})
test("two available slots are used when only priority or only history exists", () => {
  expect(guardianReadBatch("one", ["two", "three"], [], start).ids).toEqual(["one", "two"])
  expect(guardianReadBatch(null, [], ["one", "two", "three"], start).ids).toEqual(["one", "two"])
})
test("resetting the cursor gives a newly selected session immediate priority", () => {
  expect(guardianReadBatch("new", ["active"], ["old", "new"], start).ids).toEqual(["new", "old"])
  expect(guardianReadBatch(null, [], ["new-account"], start).candidates).toEqual(["new-account"])
})

test("discovered guardian sessions stay in the bounded candidates after selection changes", () => {
  const sessions = Array.from({length: 100}, (_, i) => `recent${i}`)
  const batch = guardianReadBatch("selected-old", [], sessions, start, ["found-old", "code:local"])
  expect(batch.ids).toEqual(["selected-old", "found-old"])
  expect(batch.candidates).toHaveLength(100)
  expect(batch.candidates).toContain("found-old")
})
