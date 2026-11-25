import {afterEach, describe, expect, it} from "bun:test"
import {canUninstall, listLocalApps, mergeLocalApps, uninstallLocal, useLocalAppRegistry} from "./local-apps"
import type {SeedApp} from "./seed"

const bundled: SeedApp = {id: "aios-captions", name: "字幕", summary: "实时字幕", category: "生活", installed: true, packageName: "local.aios.captions", source: "bundled"}

describe("第三方 App 在 Apps 里", () => {
  afterEach(() => useLocalAppRegistry(undefined))
  it("adds what the user installed themselves after the catalog, and never repeats a bundled one", () => {
    const merged = mergeLocalApps([bundled], [
      {packageName: "local.aios.captions", name: "字幕"},
      {packageName: "com.example.weather", name: "天气", description: "今天要不要带伞", version: "1.2.0"},
      {packageName: "", name: "无名"},
    ])
    expect(merged.map((a) => a.id)).toEqual(["aios-captions", "com.example.weather"])
    const weather = merged[1]
    expect(weather).toMatchObject({name: "天气", summary: "今天要不要带伞", installed: true, source: "local", packageName: "com.example.weather"})
    expect(canUninstall(weather)).toBe(true)
    expect(canUninstall(bundled)).toBe(false)
    expect(mergeLocalApps([], [{packageName: "com.x", name: ""}])[0]).toMatchObject({name: "com.x", summary: "自己装的 App"})
  })
  it("lists and uninstalls through the registry it was given", async () => {
    const gone: string[] = []
    useLocalAppRegistry({list: () => [{packageName: "com.x", name: "X"}], uninstall: async (name) => void gone.push(name)})
    expect(listLocalApps()).toEqual([{packageName: "com.x", name: "X"}])
    await uninstallLocal("com.x")
    expect(gone).toEqual(["com.x"])
  })
})
