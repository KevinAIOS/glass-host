import {describe, expect, it} from "bun:test"
import {AppPermissionAsker, askCopy, undecided, type GrantStore} from "./app-permission-prompt"

const manifest = {version: "1.0.0", name: "字幕", permissions: [{type: "MICROPHONE"}, {type: "LOCATION"}]}
function store(): GrantStore & {grants: Map<string, Set<string>>} {
  const grants = new Map<string, Set<string>>()
  return {
    grants,
    granted: (name) => [...(grants.get(name) ?? [])],
    set: (name, _m, permission, allowed) => {
      const set = grants.get(name) ?? new Set()
      if (allowed) set.add(permission)
      else set.delete(permission)
      grants.set(name, set)
    },
  }
}

describe("App 内权限", () => {
  it("asks in the person's words, with the App's own name", () => {
    const ask = askCopy("local.aios.captions", "MICROPHONE", manifest)
    expect(ask.title).toBe("「字幕」想用你的麦克风")
    expect(ask.message).toContain("同意后就不再问")
    expect(askCopy("com.x", "CAMERA").title).toBe("「com.x」想用你的摄像头")
  })
  it("asks each undecided declared permission before launch; 可以 is kept, 不行 is remembered for this run", async () => {
    const grants = store()
    const asked: string[] = []
    const asker = new AppPermissionAsker(grants)
    asker.setPrompter(async (ask) => {
      asked.push(ask.permission)
      return ask.permission === "MICROPHONE"
    })
    expect(await asker.askBeforeLaunch("local.aios.captions", manifest)).toEqual(["MICROPHONE"])
    expect(asked).toEqual(["MICROPHONE", "LOCATION"])
    expect(grants.granted("local.aios.captions")).toEqual(["MICROPHONE"])
    // 权限只问一次: nothing left to ask, and the refused one is not nagged about.
    expect(undecided(grants, new Set(["local.aios.captions:LOCATION"]), "local.aios.captions", manifest)).toEqual([])
    expect(await asker.askBeforeLaunch("local.aios.captions", manifest)).toEqual([])
    expect(asked.length).toBe(2)
    // Opened again later: the refusal is forgotten and LOCATION is asked once more.
    asker.reopened("local.aios.captions")
    await asker.askBeforeLaunch("local.aios.captions", manifest)
    expect(asked).toEqual(["MICROPHONE", "LOCATION", "LOCATION"])
  })
  it("a runtime ask waits for the dialog, restarts the App after 可以, and is deduplicated while up", async () => {
    const grants = store()
    const restarted: string[] = []
    const asker = new AppPermissionAsker(grants, {restart: async (name) => void restarted.push(name)})
    let resolve!: (v: boolean) => void
    let shown = 0
    // Restored in the background, not opened by the person: nothing is asked.
    asker.noticeUndecided("com.x", {version: "2", permissions: ["CAMERA"]})
    asker.setPrompter(async () => { shown += 1; return true })
    await new Promise((r) => setTimeout(r, 0))
    expect(shown).toBe(0)
    asker.setPrompter(undefined)
    asker.opened("com.x")
    asker.noticeUndecided("com.x", {version: "2", permissions: ["CAMERA"]})
    asker.noticeUndecided("com.x", {version: "2", permissions: ["CAMERA"]})
    asker.setPrompter(() => {
      shown += 1
      return new Promise((r) => (resolve = r))
    })
    await Promise.resolve()
    expect(shown).toBe(1)
    resolve(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(grants.granted("com.x")).toEqual(["CAMERA"])
    expect(restarted).toEqual(["com.x"])
  })
  it("dialogs never stack: the second App's ask waits for the first to close", async () => {
    const grants = store()
    const asker = new AppPermissionAsker(grants)
    const open: string[] = []
    const resolvers: ((v: boolean) => void)[] = []
    asker.setPrompter((ask) => {
      open.push(ask.packageName)
      return new Promise((r) => resolvers.push(r))
    })
    const a = asker.ask("com.a", "CAMERA", {version: "1", permissions: ["CAMERA"]})
    const b = asker.ask("com.b", "CAMERA", {version: "1", permissions: ["CAMERA"]})
    await new Promise((r) => setTimeout(r, 0))
    expect(open).toEqual(["com.a"])
    resolvers[0](false)
    await new Promise((r) => setTimeout(r, 0))
    expect(open).toEqual(["com.a", "com.b"])
    resolvers[1](true)
    expect(await a).toBe(false)
    expect(await b).toBe(true)
  })
  it("a refused system permission counts as 不行", async () => {
    const grants = store()
    const asker = new AppPermissionAsker(grants, {system: async () => { throw new Error("MICROPHONE_SYSTEM_PERMISSION_DENIED") }})
    asker.setPrompter(async () => true)
    expect(await asker.ask("com.x", "MICROPHONE", {version: "1", permissions: ["MICROPHONE"]})).toBe(false)
    expect(grants.granted("com.x")).toEqual([])
  })
})
