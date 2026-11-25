import {batteryEmpty, batteryLevel, batterySeverity} from "./battery"

test("unknown readings never become zero or a low-battery warning", () => {
  for (const value of [null, undefined, -1, 101, Number.NaN]) {
    expect(batteryLevel(value)).toBeNull()
    expect(batterySeverity(value)).toBe("unknown")
  }
})

test("low and critical warnings use real charge levels and stop while charging", () => {
  expect(batterySeverity(21)).toBe("normal")
  expect(batterySeverity(20)).toBe("low")
  expect(batterySeverity(5)).toBe("critical")
  expect(batterySeverity(4, true)).toBe("normal")
})

test("an empty battery is a real reading at or under 3%, never an unknown one", () => {
  expect(batteryEmpty(3)).toBe(true)
  expect(batteryEmpty(0)).toBe(true)
  expect(batteryEmpty(4)).toBe(false)
  expect(batteryEmpty(null)).toBe(false)
  expect(batteryEmpty(undefined)).toBe(false)
})
