import {expect, test} from "bun:test"
import {glassesArtworkModel, glassesHasArtwork} from "./glasses-model"

test("adapter identity selects the product render, including a renamed X3", () => {
  expect(glassesArtworkModel("Kevin 的眼镜", "aios.device.rayneo-x3-pro")).toBe("x3-pro")
  expect(glassesHasArtwork("Kevin 的眼镜", "aios.device.rayneo-x3-pro")).toBe(true)
  expect(glassesArtworkModel("Headliner", "aios.device.meta-rayban")).toBe("headliner")
  expect(glassesArtworkModel("RayNeo X3 Pro", "aios.device.meta-rayban")).toBe("wayfarer")
})

test("recognized product names render X3 without replacing the existing Meta frame images", () => {
  for (const name of ["RayNeo X3 Pro-8953", "雷鸟 X3 Pro", "AIOS_X3_8953"])
    expect(glassesArtworkModel(name)).toBe("x3-pro")
  expect(glassesArtworkModel("Ray-Ban Meta Headliner, brown")).toBe("headliner")
  expect(glassesArtworkModel("Ray-Ban Meta Scriber, black")).toBe("scriber")
  expect(glassesArtworkModel("Ray-Ban Meta Blayzer, blue")).toBe("blayzer")
  expect(glassesArtworkModel("RB Meta 01H6")).toBe("wayfarer")
})

test("an unknown detected family never inherits a known product image", () => {
  expect(glassesHasArtwork("Lumen Air")).toBe(false)
  expect(glassesHasArtwork("X3 Pro", "aios.device.unknown")).toBe(false)
  expect(glassesHasArtwork("Ray-Ban Meta", "aios.device.unknown")).toBe(false)
})
