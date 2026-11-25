import {expect, test} from "bun:test"
import {ControllerDeviceGateway, companionApp, deviceGateway, firmwareUpdateOwner, setDeviceGateway, subscribeGateway} from "./device"
import {glassesArtworkModel, glassesHasArtwork} from "../glasses-model"

type Dev = {id: string; name: string; profile: string}
type Known = Dev & {available: boolean; battery: number | null; charging: boolean | null}
function controller(searchResult = true, pairResult = true, errorCode?: string) {
  const listeners = new Set<() => void>()
  const state = {
    phase: "idle",
    device: null as Dev | null,
    connection: {state: "disconnected"},
    linkReason: undefined as "meta-authorization" | undefined,
    candidates: [] as Dev[],
    searched: false,
    errorCode,
    known: undefined as Known[] | undefined,
    capabilities: undefined as {id: string; declaration: string}[] | undefined,
  }
  let scans = 0
  const profiles: string[] = []
  const calls: string[] = []
  const notify = () => listeners.forEach((fn) => fn())
  return {
    state,
    calls,
    profiles,
    get scans() { return scans },
    getSnapshot: () => state,
    notify,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    start: async () => {},
    stop: () => {calls.push("stop"); state.phase = "idle"; state.connection = {state: "disconnected"}; notify()},
    refreshConnection: async () => {},
    search: async (profile?: string) => {
      scans++
      if (profile) profiles.push(profile)
      if (searchResult) {
        state.candidates = [{id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban"}]
        state.searched = true
        notify()
      }
      return searchResult
    },
    pair: async (device: Dev) => {
      calls.push(`pair:${device.id}`)
      if (pairResult) { state.device = device; notify() }
      return pairResult
    },
    reconnect: async () => true,
    disconnect: async () => { calls.push("disconnect"); state.connection = {state: "disconnected"}; notify(); return true },
    forget: async () => { calls.push(`forget:${state.device?.id}`); state.device = null; notify(); return true },
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
/** Puts a real pair on the link with a live reading, as the controller and status events would. */
function linked(real: ReturnType<typeof controller>, reading: {battery: number | null; charging: boolean | null}) {
  real.state.device = {id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban"}
  real.state.connection = {state: "connected"}
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => reading.battery, async () => true, async () => ({}), () => reading.charging, () => 1_700_000_000_000)
  real.notify()
  gateway.batteryChanged()
  return gateway
}

async function settled(gateway: ControllerDeviceGateway) {
  for (let i = 0; i < 120 && gateway.snapshot().pairing.step === "searching"; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  return gateway.snapshot().pairing
}

test("real pairing requests Nearby Devices access before scanning", async () => {
  const denied = controller()
  const blocked = new ControllerDeviceGateway(denied, "aios.device.meta-rayban", () => null, async () => false)
  blocked.search()
  expect(await settled(blocked)).toEqual({step: "not-found", reason: "permission"})
  expect(denied.scans).toBe(0)

  const allowed = controller()
  const ready = new ControllerDeviceGateway(allowed, "aios.device.meta-rayban", () => null, async () => true)
  ready.search()
  expect(ready.snapshot().pairing.step).toBe("searching")
  expect(await settled(ready)).toEqual({step: "found", candidate: {id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban"}})
  expect(allowed.scans).toBe(1)
})

test("pairing explicitly selects X3 and filters unrelated candidates; retry keeps its profile", async () => {
  const real = controller()
  real.search = async profile => {
    if (profile) real.profiles.push(profile)
    real.state.candidates = [
      {id: "meta-other", name: "Meta", profile: "aios.device.meta-rayban"},
      {id: "x3-peer", name: "RayNeo X3 Pro", profile: "aios.device.rayneo-x3-pro"},
    ]
    return true
  }
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => null, async () => true)
  gateway.search("aios.device.rayneo-x3-pro")
  expect(await settled(gateway)).toMatchObject({step: "found", candidate: {id: "x3-peer"}})
  expect(gateway.snapshot().pairingProfile).toBe("aios.device.rayneo-x3-pro")
  gateway.search()
  expect(await settled(gateway)).toMatchObject({step: "found", candidate: {id: "x3-peer"}})
  expect(real.profiles).toEqual(["aios.device.rayneo-x3-pro", "aios.device.rayneo-x3-pro"])
  gateway.cancelPairing()
})

test("cancel closes the real controller and pending permission cannot start a later scan", async () => {
  const real = controller()
  let permit!: (allowed: boolean) => void
  const permission = new Promise<boolean>(resolve => {permit = resolve})
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => null, () => permission)
  gateway.search(); await tick()
  gateway.cancelPairing()
  expect(real.calls).toEqual(["stop"])
  permit(true); await tick()
  expect(real.scans).toBe(0)
  expect(gateway.snapshot().pairing).toEqual({step: "idle"})
})

test("dedicated cancel interrupts busy pairing and late failure does not reopen the sheet", async () => {
  const base = controller()
  let fail!: (error: Error) => void
  base.pair = () => new Promise<boolean>((_resolve, reject) => {fail = reject})
  const real = {...base, cancelPairing: async () => {base.calls.push("cancelPairing")}}
  const candidate = {id: "x3-peer", name: "RayNeo X3 Pro", profile: "aios.device.rayneo-x3-pro"}
  base.state.candidates = [candidate]
  const gateway = new ControllerDeviceGateway(real, "aios.device.rayneo-x3-pro", () => null, async () => true)
  gateway.connect(candidate)
  gateway.cancelPairing()
  expect(base.calls).toEqual(["cancelPairing"])
  fail(new Error("cancelled")); await tick()
  expect(gateway.snapshot().pairing).toEqual({step: "idle"})
})

test("a previous connected Meta cannot complete the pending X3 connection", async () => {
  const real = controller()
  const candidate = {id: "x3-peer", name: "RayNeo X3 Pro", profile: "aios.device.rayneo-x3-pro"}
  real.state.device = {id: "meta-1", name: "Meta", profile: "aios.device.meta-rayban"}
  real.state.connection = {state: "connected"}
  real.state.candidates = [candidate]
  real.pair = async () => {real.notify(); return true}
  const gateway = new ControllerDeviceGateway(real, "aios.device.rayneo-x3-pro", () => null, async () => true)
  gateway.connect(candidate); await tick()
  expect(gateway.snapshot().pairing.step).toBe("connecting")
  real.state.device = candidate; real.notify()
  expect(gateway.snapshot().pairing.step).toBe("idle")
})

test("X3 uses declared capabilities only and cannot inherit Meta battery or firmware ownership", () => {
  const real = controller()
  real.state.device = {id: "x3-peer", name: "RayNeo X3 Pro", profile: "aios.device.rayneo-x3-pro"}
  real.state.connection = {state: "connected"}
  const gateway = new ControllerDeviceGateway(real, "aios.device.rayneo-x3-pro", () => 90, async () => true, async () => ({}), () => true)
  expect(gateway.snapshot().devices[0]).toMatchObject({capabilities: [], firmwareUpdate: "companion"})
  expect(gateway.snapshot().devices[0]?.battery).toBeUndefined()
  expect(gateway.snapshot().devices[0]?.charging).toBeUndefined()
  real.state.capabilities = [{id: "aios.photo", declaration: "supported"}, {id: "aios.display", declaration: "supported"}, {id: "aios.microphone", declaration: "unsupported"}]
  real.notify()
  expect(gateway.snapshot().devices[0]?.capabilities).toEqual(["camera", "display"])
  expect(firmwareUpdateOwner(undefined, "aios.device.rayneo-x3-pro")).toBe("companion")
})

test("a real candidate uses its own charge reading and only blocks pairing when critical", async () => {
  const low = new ControllerDeviceGateway(controller(), "aios.device.meta-rayban", () => null, async () => true,
    async () => ({battery: 4, charging: false}))
  low.search()
  expect(await settled(low)).toMatchObject({step: "low-battery", candidate: {battery: 4}})

  const charging = new ControllerDeviceGateway(controller(), "aios.device.meta-rayban", () => null, async () => true,
    async () => ({battery: 4, charging: true}))
  charging.search()
  expect(await settled(charging)).toMatchObject({step: "found", candidate: {battery: 4, charging: true}})
})

test("product art follows frame name and falls back to one Wayfarer render without color guessing", () => {
  expect(glassesArtworkModel("Ray-Ban Meta Headliner, brown")).toBe("headliner")
  expect(glassesArtworkModel("Ray-Ban Meta Scriber, black")).toBe("scriber")
  expect(glassesArtworkModel("Ray-Ban Meta Blayzer, blue")).toBe("blayzer")
  expect(glassesArtworkModel("RB Meta 01H6")).toBe("wayfarer")
})

test("artwork comes from the product, not a maker flag", () => {
  expect(glassesHasArtwork("Anything", "aios.device.meta-rayban")).toBe(true)
  expect(glassesHasArtwork("RB Meta 01H6")).toBe(true)
  expect(glassesHasArtwork("AIOS Glass G1")).toBe(false)
  expect(glassesHasArtwork("Lumen Air")).toBe(false)
})

test("firmware ownership follows the adapter's aios.ota declaration", () => {
  expect(firmwareUpdateOwner([{id: "aios.ota", declaration: "unsupported"}], "aios.device.camera-audio-reference")).toBe("companion")
  expect(firmwareUpdateOwner([{id: "aios.ota", declaration: "supported"}], "aios.device.meta-rayban")).toBe("hub")
  // Until the controller forwards declarations, only Meta glasses are known to be companion-updated.
  expect(firmwareUpdateOwner(undefined, "aios.device.meta-rayban")).toBe("companion")
  expect(firmwareUpdateOwner(undefined, "aios.device.camera-audio-reference")).toBe("hub")
  expect(companionApp("aios.device.meta-rayban")).toBe("Meta AI")
})

test("a drop while charging is 「盒子里」; the glasses only charge in the case", () => {
  const real = controller()
  const reading = {battery: 64 as number | null, charging: true as boolean | null}
  const gateway = linked(real, reading)
  expect(gateway.snapshot().devices[0]).toMatchObject({phase: "connected", inCase: true, charging: true, battery: 64})
  reading.battery = null; reading.charging = null
  gateway.batteryChanged() // the null reading after the link goes must not erase the last one
  real.state.connection = {state: "disconnected"}
  real.notify()
  expect(gateway.snapshot().devices[0]).toMatchObject({phase: "in-case", lastSeen: 1_700_000_000_000})
  real.state.connection = {state: "connected"}
  real.notify()
  expect(gateway.snapshot().devices[0].phase).toBe("connected")
})

test("a drop at an empty battery is 「没电」; an ordinary or user-requested drop is 未连接", () => {
  const empty = controller()
  const low = {battery: 3 as number | null, charging: false as boolean | null}
  const drained = linked(empty, low)
  empty.state.connection = {state: "disconnected"}
  empty.notify()
  expect(drained.snapshot().devices[0].phase).toBe("battery")

  const plain = controller()
  const fine = {battery: 50 as number | null, charging: false as boolean | null}
  const away = linked(plain, fine)
  plain.state.connection = {state: "disconnected"}
  plain.notify()
  expect(away.snapshot().devices[0]).toMatchObject({phase: "away", lastSeen: 1_700_000_000_000})

  const asked = controller()
  const charging = {battery: 2 as number | null, charging: true as boolean | null}
  const user = linked(asked, charging)
  user.disconnect()
  return tick().then(() => expect(user.snapshot().devices[0].phase).toBe("away"))
})

test("every known pair is listed; select() releases the current one and pairs the chosen one", async () => {
  const real = controller()
  const gateway = linked(real, {battery: 80, charging: false})
  real.state.known = [
    {id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban", available: true, battery: 80, charging: false},
    {id: "meta-2", name: "Ray-Ban Meta Scriber", profile: "aios.device.meta-rayban", available: true, battery: 41, charging: true},
  ]
  real.notify()
  const {devices, activeId} = gateway.snapshot()
  expect(activeId).toBe("meta-1")
  expect(devices.map((d) => d.id)).toEqual(["meta-1", "meta-2"])
  expect(devices[1]).toMatchObject({standby: true, phase: "away", battery: 41, charging: true})
  gateway.select("meta-2")
  expect(gateway.snapshot().devices[1]).toMatchObject({phase: "reconnecting", switching: true})
  await tick(); await tick()
  expect(real.calls).toEqual(["disconnect", "pair:meta-2"])
  expect(gateway.snapshot().activeId).toBe("meta-2")
  expect(gateway.snapshot().devices.find((d) => d.id === "meta-1")).toMatchObject({standby: true})
  gateway.select("meta-2") // already in use: nothing to do
  await tick()
  expect(real.calls).toHaveLength(2)
  gateway.reconnect("meta-1") // reconnecting another pair means switching to it
  await tick(); await tick()
  expect(real.calls.slice(2)).toEqual(["disconnect", "pair:meta-1"])
})

test("without an adapter list the gateway still remembers the pairs it has seen this session", () => {
  const real = controller()
  const gateway = linked(real, {battery: 80, charging: false})
  real.state.device = {id: "meta-2", name: "Second", profile: "aios.device.meta-rayban"}
  real.notify()
  expect(gateway.snapshot().devices.map((d) => [d.id, d.standby ?? false])).toEqual([["meta-1", true], ["meta-2", false]])
})

test("forgetting a standby pair goes through select + forget and returns to the pair in use", async () => {
  const real = controller()
  const gateway = linked(real, {battery: 80, charging: false})
  real.state.known = [
    {id: "meta-1", name: "One", profile: "aios.device.meta-rayban", available: true, battery: 80, charging: false},
    {id: "meta-2", name: "Two", profile: "aios.device.meta-rayban", available: false, battery: null, charging: null},
  ]
  real.notify()
  gateway.forget("meta-2")
  for (let i = 0; i < 6; i++) await tick()
  expect(real.calls).toEqual(["disconnect", "pair:meta-2", "forget:meta-2", "pair:meta-1"])
})

test("连一副新的 offers a pair the Hub has not connected before", async () => {
  const real = controller()
  real.search = async () => {
    real.state.candidates = [
      {id: "meta-1", name: "Known", profile: "aios.device.meta-rayban"},
      {id: "meta-2", name: "New", profile: "aios.device.meta-rayban"},
    ]
    real.notify()
    return true
  }
  const gateway = linked(real, {battery: 80, charging: false})
  gateway.search()
  expect(await settled(gateway)).toMatchObject({step: "found", candidate: {id: "meta-2", name: "New"}})
})

test("scan failure is shown instead of leaving the pairing sheet spinning", async () => {
  const failed = controller(false)
  const gateway = new ControllerDeviceGateway(failed, "aios.device.meta-rayban", () => null, async () => true)
  gateway.search()
  expect(await settled(gateway)).toEqual({step: "not-found", reason: "scan"})
})

test("Meta registration directs the user to finish authorization", async () => {
  const unregistered = controller(false, true, "aios.error.not_ready")
  const gateway = new ControllerDeviceGateway(unregistered, "aios.device.meta-rayban", () => null, async () => true)
  gateway.search()
  expect(await settled(gateway)).toEqual({step: "not-found", reason: "authorization"})
  unregistered.state.linkReason = "meta-authorization"
  await gateway.resumeAfterAuthorization()
  expect(await settled(gateway)).toEqual({step: "not-found", reason: "authorization"})
  expect(unregistered.scans).toBe(1)
  unregistered.state.linkReason = undefined
  await gateway.resumeAfterAuthorization()
  await settled(gateway)
  expect(unregistered.scans).toBe(2)
})

test("pairing completes only when Meta reports a ready connection", async () => {
  const real = controller()
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => null, async () => true)
  gateway.search()
  const found = await settled(gateway)
  if (found.step !== "found") throw new Error("expected candidate")
  gateway.connect(found.candidate)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(gateway.snapshot().pairing).toMatchObject({step: "connecting", progress: 0.7})
  real.state.connection.state = "connected"
  real.notify()
  expect(gateway.snapshot().pairing).toEqual({step: "idle"})
})

test("reconnect shows an attempt, then a failure until Meta reports ready", async () => {
  const real = controller()
  real.state.device = {id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban"} as never
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban")
  gateway.reconnect()
  expect(gateway.snapshot().devices[0].phase).toBe("reconnecting")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(gateway.snapshot().devices[0].phase).toBe("failed")
  real.state.connection.state = "connected"
  real.notify()
  expect(gateway.snapshot().devices[0].phase).toBe("connected")
})

test("X3 reconnect restores consent before BLE; denial and stop suppress connection", async () => {
  for (const outcome of ["allow", "deny", "stop", "switch"] as const) {
    const real = controller(), calls: string[] = []
    real.state.device = {id: "x3", name: "X3", profile: "aios.device.rayneo-x3-pro"} as never
    let answer!: (allowed: boolean) => void
    real.reconnect = async () => {calls.push("connect"); return true}
    const gateway = new ControllerDeviceGateway(real, "aios.device.rayneo-x3-pro", () => null,
      () => {calls.push("permission"); return new Promise<boolean>(resolve => {answer = resolve})})
    gateway.reconnect()
    expect(calls).toEqual(["permission"])
    if (outcome === "stop") gateway.disconnect()
    if (outcome === "switch") real.state.device = {id: "meta", name: "Meta", profile: "aios.device.meta-rayban"} as never
    answer(outcome !== "deny")
    await tick()
    expect(calls).toEqual(outcome === "allow" ? ["permission", "connect"] : ["permission"])
  }
})

test("Meta reconnect does not enter the X3 consent recovery path", async () => {
  const real = controller()
  real.state.device = {id: "meta", name: "Meta", profile: "aios.device.meta-rayban"} as never
  let permissions = 0, connections = 0
  real.reconnect = async () => {connections++; return true}
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => null,
    async () => {permissions++; return false})
  gateway.reconnect(); await tick()
  expect(permissions).toBe(0); expect(connections).toBe(1)
})

test("a live battery update refreshes the connected device card", () => {
  const real = controller()
  real.state.device = {id: "meta-1", name: "Ray-Ban Meta", profile: "aios.device.meta-rayban"} as never
  real.state.connection.state = "connected"
  let level = 40
  const gateway = new ControllerDeviceGateway(real, "aios.device.meta-rayban", () => level)
  expect(gateway.snapshot().devices[0].battery).toBe(40)
  level = 19
  gateway.batteryChanged()
  expect(gateway.snapshot().devices[0].battery).toBe(19)
})

test("device subscribers follow the gateway when login switches to real data", () => {
  const previous = deviceGateway()
  const first = controller()
  const second = controller()
  const oldGateway = new ControllerDeviceGateway(first, "aios.device.meta-rayban")
  const realGateway = new ControllerDeviceGateway(second, "aios.device.meta-rayban")
  let updates = 0
  const unsubscribe = subscribeGateway(() => updates++)
  try {
    setDeviceGateway(oldGateway)
    setDeviceGateway(realGateway)
    const afterSwitch = updates
    first.notify()
    expect(updates).toBe(afterSwitch)
    second.notify()
    expect(updates).toBe(afterSwitch + 1)
  } finally {
    unsubscribe()
    setDeviceGateway(previous)
  }
})
