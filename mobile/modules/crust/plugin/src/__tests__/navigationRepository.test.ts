import {describe, expect, test} from "bun:test"
import {configureNavigationRepository} from "../withAndroid"

const input = "allprojects {\n  repositories {\n    google()\n    mavenCentral()\n  }\n}\n"

describe("navigation build repository", () => {
  test("China has no Mapbox download endpoint or credential requirement", () => {
    expect(configureNavigationRepository(input, true)).toBe(input)
  })
  test("global builds retain one authenticated Mapbox repository", () => {
    const global = configureNavigationRepository(input, false)
    expect(global).toContain("MAPBOX_DOWNLOADS_TOKEN")
    expect(global.match(/api\.mapbox\.com/g)).toHaveLength(1)
    expect(configureNavigationRepository(global, false)).toBe(global)
  })
  test("switching an existing global prebuild to China removes only our repository", () => {
    const china = configureNavigationRepository(configureNavigationRepository(input, false), true)
    expect(china).not.toContain("mapbox")
    expect(china).not.toContain("MAPBOX_DOWNLOADS_TOKEN")
    expect(china).toContain("google()")
    expect(china).toContain("mavenCentral()")
    expect(configureNavigationRepository(china, true)).toBe(china)
    expect(configureNavigationRepository(china, false)).toContain("api.mapbox.com")
  })
  test("inserts the repository in a host without an allprojects block", () => {
    expect(configureNavigationRepository("// custom host\n", false)).toContain("allprojects")
  })
})
