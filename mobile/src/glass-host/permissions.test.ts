import {expect, test} from "bun:test"
import {HostPermissions} from "./permissions"
const store = () => {
  let data: string[] = []
  return {
    load: () => data,
    save: (ids: string[]) => {
      data = ids
    },
  }
}
test("Host consent and system permission are both required and survive a restart", async () => {
  const storage = store()
  let system = true
  const env = {check: async () => system, request: async () => system}
  const permissions = new HostPermissions(storage, env)
  await permissions.refresh()
  expect(permissions.snapshot().find((p) => p.id === "aios.permission.camera")?.state).toBe("unknown")
  expect(await permissions.grant(["aios.permission.camera"])).toBe(true)
  const restored = new HostPermissions(storage, env)
  await restored.refresh()
  expect(restored.snapshot().find((p) => p.id === "aios.permission.camera")?.state).toBe("granted")
  system = false
  await restored.refresh()
  expect(restored.snapshot().find((p) => p.id === "aios.permission.camera")?.state).toBe("denied")
})
test("revocation wins over an outstanding OS permission prompt", async () => {
  let finish!: (v: boolean) => void
  const p = new HostPermissions(store(), {check: async () => true, request: () => new Promise((r) => (finish = r))})
  const pending = p.grant(["aios.permission.microphone"])
  p.revoke(["aios.permission.microphone"])
  finish(true)
  expect(await pending).toBe(false)
  expect(p.snapshot().find((p) => p.id === "aios.permission.microphone")?.state).toBe("denied")
})

test("foreground refresh during companion authorization does not discard the granted result", async () => {
  let finish!: (v: boolean) => void
  const storage = store()
  const permissions = new HostPermissions(storage, {
    check: async () => true,
    request: () => new Promise((r) => (finish = r)),
  })
  const pending = permissions.grant(["aios.permission.camera"])
  await permissions.refresh()
  finish(true)
  expect(await pending).toBe(true)
  expect(storage.load()).toContain("aios.permission.camera")
  expect(permissions.snapshot().find((p) => p.id === "aios.permission.camera")?.state).toBe("granted")
})

test("camera consent is rechecked when the companion becomes ready after cold startup", async () => {
  let ready = false
  const p = new HostPermissions({load: () => ["aios.permission.camera"], save: () => {}}, {
    check: async () => ready, request: async () => { throw new Error("Must not prompt") },
  })
  await p.refresh()
  expect(await p.isGranted("aios.permission.camera")).toBe(false)
  ready = true
  expect(await p.isGranted("aios.permission.camera")).toBe(true)
  expect(await p.isGranted("aios.permission.microphone")).toBe(false)
})

test("revocation during a use-time check cannot authorize the pending operation", async () => {
  let finish!: (v: boolean) => void
  const p = new HostPermissions({load: () => ["aios.permission.camera"], save: () => {}}, {
    check: () => new Promise(r => { finish = r }), request: async () => true,
  })
  const pending = p.isGranted("aios.permission.camera")
  p.revoke(["aios.permission.camera"])
  finish(true)
  expect(await pending).toBe(false)
})
