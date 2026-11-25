import {expect, test} from "bun:test"
import {metaFrameLowerBound} from "./meta-frame-time"

test("capture queue before native invocation cannot age a newly delivered running-stream frame", () => {
  // The source request began at 0; MediaStore waited 18 s. Native received a frame
  // 200 ms after invocation; its conservative provenance is 18200, not 0 or now.
  expect(metaFrameLowerBound(18000, 200, 203)).toBe(18200)
})

test("an existing fresh frame may predate the native call by up to 1 s", () => {
  expect(metaFrameLowerBound(1000, -900, 3)).toBe(100)
})

test("file imports and reading cannot manufacture a newer capture timestamp", () => {
  const captured = metaFrameLowerBound(1000, -100, 3)
  expect(captured).toBe(900)
  const readFinishedAt = 2400
  expect(readFinishedAt - captured!).toBe(1500) // still too old for the <= 1 s look gate.
})

test("invalid, future or missing native time never becomes a capture bound", () => {
  for (const relative of [undefined, NaN, Infinity, -1001, 4]) expect(metaFrameLowerBound(1000, relative, 3)).toBeUndefined()
})
