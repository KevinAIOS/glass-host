import {expect, test} from "bun:test"
import {X3AudioRoute, isX3AudioPeer, type X3AudioBinding, type X3AudioContext, type X3AudioPeer} from "./audio-route"
const peer: X3AudioPeer = {name: "X3 user selected", address: "11:22:33:44:55:66", hfpConnected: true, a2dpConnected: true}
function setup() {
  const context: X3AudioContext = {selected: true, connected: true, permitted: true, deviceId: "ble-public", nativeId: "native-install", session: {}}
  let binding: X3AudioBinding | undefined
  let native: Record<string, unknown> = {}, reads = 0
  let peers = async () => [peer]
  const writes: unknown[][] = []
  const route = new X3AudioRoute({context: () => context, load: () => binding, save: value => {binding = value},
    peers: () => peers(), configure: (enabled, targetAddress, name) => {writes.push([enabled,targetAddress,name]); native = {enabled,targetAddress,strictTarget: enabled,generation: 5}},
    snapshot: () => {reads++; return native}})
  return {route,context,writes, reads: () => reads, native: () => native, binding: () => binding, peers: (value: typeof peers) => {peers=value}}
}
test("no automatic first-peer binding; explicit association keeps BLE, native and classic identities distinct", async () => {
  const f=setup(); f.route.reconcile(); expect(f.writes).toHaveLength(0); expect(f.route.configured()).toBe(false)
  await f.route.select(peer)
  expect(f.binding()).toEqual({deviceId:"ble-public",nativeId:"native-install",peer})
  expect(f.route.configured()).toBe(true); expect(f.route.verified()).toBe(false)
  f.route.reconcile(); expect(f.writes).toHaveLength(1)
})
test("only verified current address and generation PCM can flow; phone fallback never passes", async () => {
  const f=setup(); await f.route.select(peer)
  Object.assign(f.native(),{state:"recording",route:"glasses_sco",routeIdentityVerified:true})
  const event={audioTargetAddress:peer.address,audioGeneration:5}
  expect(f.route.acceptsPcm(event)).toBe(true)
  expect(f.route.acceptsPcm({...event,audioGeneration:4})).toBe(false)
  expect(f.route.acceptsPcm({...event,audioTargetAddress:"AA:BB:CC:DD:EE:FF"})).toBe(false)
  expect(f.route.acceptsPcm({})).toBe(false)
  f.native().route="phone_mic_fallback"; expect(f.route.acceptsPcm(event)).toBe(false)
  f.native().route="glasses_sco"; f.context.permitted=false; expect(f.route.acceptsPcm(event)).toBe(false)
  f.route.reconcile(); expect(f.writes.at(-1)).toEqual([false,null,null])
})
test("changed native installation, device selection, or pairing sheet cancellation cannot finish late enumeration", async () => {
  for (const change of [(f:ReturnType<typeof setup>)=>{f.context.nativeId="replacement"},
    (f:ReturnType<typeof setup>)=>{f.context.selected=false}, (f:ReturnType<typeof setup>)=>{f.context.session={}}]) {
    const f=setup(); let release!:(peers:X3AudioPeer[])=>void
    f.peers(()=>new Promise(resolve=>{release=resolve}))
    const selecting=f.route.select(peer); change(f); release([peer])
    await expect(selecting).rejects.toThrow("X3_AUDIO_DEVICE_CHANGED"); expect(f.writes).toHaveLength(0)
  }
  const f=setup(); await expect(f.route.select(peer,()=>false)).rejects.toThrow(); expect(f.binding()).toBeUndefined()
})
test("unconnected/unbonded candidate is rejected; replacement identity does not inherit previous association", async () => {
  const f=setup(); f.peers(async()=>[{...peer,hfpConnected:false}]); await expect(f.route.select(peer)).rejects.toThrow()
  f.peers(async()=>[peer]); await f.route.select(peer); f.context.nativeId="other"
  expect(f.route.configured()).toBe(false); f.route.reconcile(); expect(f.writes.at(-1)).toEqual([false,null,null])
})
test("changing route does not disable or reconfigure Meta; explicit X3 reentry can restore its native target", async () => {
  const f=setup(); await f.route.select(peer); f.context.selected=false; f.route.reconcile()
  expect(f.writes).toHaveLength(1)
  f.context.selected=true; f.native().enabled=false; f.route.reconcile()
  expect(f.writes).toHaveLength(2)
})


test("same connected public device with replacement BLE session invalidates old PCM before reconfiguration", async () => {
  const f=setup(); await f.route.select(peer)
  Object.assign(f.native(),{state:"recording",route:"glasses_sco",routeIdentityVerified:true})
  const event={audioTargetAddress:peer.address,audioGeneration:5}
  expect(f.route.acceptsPcm(event)).toBe(true)
  f.context.session={}
  expect(f.route.acceptsPcm(event)).toBe(false)
  f.route.reconcile()
  expect(f.writes.slice(-2)).toEqual([[false,null,null],[true,peer.address,peer.name]])
  // Native must produce verified input anew. Capability/status refresh alone is inert.
  expect(f.route.acceptsPcm(event)).toBe(false)
  const count=f.writes.length; f.route.reconcile(); f.route.reconcile()
  expect(f.writes).toHaveLength(count)
})


test("each PCM or native input decision makes one fresh native read, not nested bridge reads", async () => {
  const f=setup(); await f.route.select(peer)
  Object.assign(f.native(),{state:"recording",route:"glasses_sco",routeIdentityVerified:true})
  const event={audioTargetAddress:peer.address,audioGeneration:5}
  for (const decision of [()=>f.route.acceptsPcm(event),()=>f.route.inputToken(event),()=>f.route.verified(),()=>f.route.configured()]) {
    const before=f.reads(); decision(); expect(f.reads()-before).toBe(1)
  }
  f.native().generation=6
  expect(f.route.acceptsPcm(event)).toBe(false)
})

const rayneo = {...peer, name: "RayNeo X3 Pro-8953"}
test("pairing automatically associates the unique X3 peer, excluding Meta and other accessories", async () => {
  const f = setup(); let inventories = 0
  f.peers(async () => {inventories++; return [{...peer, name: "RB Meta", address: "01:02:03:04:05:06"}, rayneo]})
  expect(await f.route.autoAssociate()).toBe("associated")
  expect(f.binding()?.peer).toEqual(rayneo)
  expect(f.writes).toEqual([[true, peer.address, rayneo.name]])
  expect(inventories).toBe(1)
  // Reopening a completed flow adds no bonded-profile wait or route restart.
  expect(await f.route.autoAssociate()).toBe("associated")
  expect(inventories).toBe(1); expect(f.writes).toHaveLength(1)
})
test("a saved association is reused ahead of other X3 peers, even after the user renames it", async () => {
  const f = setup(); await f.route.select(peer)
  f.native().enabled = false
  f.peers(async () => [peer, {...rayneo, address: "01:02:03:04:05:06"}])
  expect(await f.route.autoAssociate()).toBe("associated")
  expect(f.binding()?.peer.address).toBe(peer.address)
})
test("the advertised X3 suffix selects the same glasses among several bonded X3 devices", async () => {
  const f = setup(); f.context.name = "AIOS_X3_8953"
  f.peers(async () => [{...rayneo, name: "RayNeo X3 Pro-18953", address: "01:02:03:04:05:06"}, rayneo])
  expect(await f.route.autoAssociate()).toBe("associated")
  expect(f.binding()?.peer).toEqual(rayneo)
})
test("multiple X3 peers without a matching identity ask for selection instead of binding the first", async () => {
  const f = setup(); f.peers(async () => [rayneo, {...rayneo, address: "01:02:03:04:05:06"}])
  expect(await f.route.autoAssociate()).toBe("selection-required")
  expect(f.binding()).toBeUndefined(); expect(f.writes).toHaveLength(0)
})
test("old disconnected X3 bonds do not add a manual step when one matching X3 has live call audio", async () => {
  const f = setup()
  f.peers(async () => [{...rayneo, address: "01:02:03:04:05:06", hfpConnected: false}, rayneo])
  expect(await f.route.autoAssociate()).toBe("associated")
  expect(f.binding()?.peer.address).toBe(rayneo.address)
})
test("a mismatched advertised identity, missing saved peer, or non-X3 inventory is not auto-associated", async () => {
  const suffix = setup(); suffix.context.name = "AIOS_X3_AAAA"; suffix.peers(async () => [rayneo])
  expect(await suffix.route.autoAssociate()).toBe("not-found")
  expect(suffix.writes).toHaveLength(0)
  const saved = setup(); await saved.route.select(peer); saved.native().enabled = false
  saved.peers(async () => [{...rayneo, address: "01:02:03:04:05:06"}])
  expect(await saved.route.autoAssociate()).toBe("not-found")
  expect(saved.binding()?.peer.address).toBe(peer.address)
  const other = setup(); other.peers(async () => [peer, {...rayneo, address: "00:00:00:00:00:00"}])
  expect(await other.route.autoAssociate()).toBe("not-found"); expect(other.writes).toHaveLength(0)
})
test("automatic association keeps the existing HFP requirement and does not start another audio path", async () => {
  const f = setup(); f.peers(async () => [{...rayneo, hfpConnected: false}])
  expect(await f.route.autoAssociate()).toBe("hfp-disconnected")
  expect(f.binding()).toBeUndefined(); expect(f.writes).toHaveLength(0)
})
test("closing pairing or switching away during automatic enumeration cannot commit a late association", async () => {
  for (const change of ["cancel", "session", "device", "permission", "meta"]) {
    const f = setup(); let current = true, release!: (peers: X3AudioPeer[]) => void
    f.peers(() => new Promise(resolve => {release = resolve}))
    const task = f.route.autoAssociate(() => current)
    if (change === "cancel") current = false
    if (change === "session") f.context.session = {}
    if (change === "device") f.context.nativeId = "replacement"
    if (change === "permission") f.context.permitted = false
    if (change === "meta") f.context.selected = false
    release([rayneo]); await expect(task).rejects.toThrow("X3_AUDIO_DEVICE_CHANGED")
    expect(f.binding()).toBeUndefined(); expect(f.writes).toHaveLength(0)
  }
})
test("automatic association never requests permission or touches native audio when Meta is selected", async () => {
  const f = setup(); f.context.selected = false; let inventories = 0
  f.peers(async () => {inventories++; return [rayneo]})
  await expect(f.route.autoAssociate()).rejects.toThrow("X3_AUDIO_DEVICE_NOT_READY")
  expect(inventories).toBe(0); expect(f.writes).toHaveLength(0)
  expect(isX3AudioPeer(rayneo)).toBe(true); expect(isX3AudioPeer({...peer, name: "Ray-Ban Meta"})).toBe(false)
})
