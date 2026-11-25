/** Run separately: bun mobile/src/glass-host/screens/settings/Pairing.ui-check.mts.
 * Native-module mocks are intentionally confined to this process. No device calls. */
import {mock} from "bun:test"
import assert from "node:assert/strict"
import React from "react"
import Renderer, {act} from "react-test-renderer"
import type {Hub} from "../context"
import type {AlertSpec} from "../../components/overlay"

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true})
const component = (name: string) => ({children, ...props}: Record<string, unknown>) => React.createElement(name, props, children as React.ReactNode)
class Value {constructor(_: number) {} setValue(_: number) {} interpolate() {return 1}}
mock.module("react-native", () => ({View: component("View"), Text: component("Text"),
  Animated: {Value, View: component("Animated.View")}, Easing: {ease: 0, inOut: (v: unknown) => v}}))
mock.module("expo-haptics", () => ({impactAsync: async () => {}, ImpactFeedbackStyle: {Light: 1}}))
mock.module("../../GlassesArtwork", () => ({GlassesArtwork: component("GlassesArtwork")}))
mock.module("../../components/primitives", () => Object.fromEntries(
  ["Chevron", "FadeIn", "GlassesGlyph", "Pill", "Press", "ProgressBar", "TextLink"].map(name => [name, component(name)])))
mock.module("../../components/motion", () => ({nativeDriver: false, progressHold: 0, useReducedMotion: () => true}))

let selection: {deviceId: string; nativeId: string; session: object} | null
let associated = 0, selected = 0, granted = 0
let associate: (current: () => boolean) => Promise<string>
let grantedBefore = true
const audioPeers = [
  {name: "RB Meta", address: "11:22:33:44:55:66", hfpConnected: true, a2dpConnected: true},
  {name: "RayNeo X3 Pro-8953", address: "22:22:33:44:55:66", hfpConnected: true, a2dpConnected: true},
  {name: "RayNeo X3 Pro-1234", address: "33:22:33:44:55:66", hfpConnected: true, a2dpConnected: true},
]
mock.module("../../x3/audio", () => ({x3Audio: {selectionTarget: () => selection,
  autoAssociate: (current: () => boolean) => {associated++; return associate(current)},
  peers: async () => audioPeers, select: async (_peer: unknown, current: () => boolean) => {assert(current()); selected++}}}))
mock.module("../../platform", () => ({hostPermissions: {isGranted: async () => grantedBefore,
  grant: async () => {granted++; return true}}}))

let snapshot: {pairing: Record<string, unknown>; pairingProfile: string; devices: Record<string, unknown>[]; activeId?: string}
let searches: (string | undefined)[] = [], alerts: AlertSpec[] = []
const gateway = {search: (profile?: string) => {searches.push(profile)}, cancelPairing: () => {}, snapshot: () => snapshot}
mock.module("../../data/device", () => ({deviceGateway: () => gateway, useDevices: () => ({...snapshot, gateway})}))
const {openPairing, openX3AudioPairing} = await import("./Pairing")
let factory: (close: () => void) => React.ReactNode
const hub = {overlay: {sheet: (value: typeof factory) => {factory = value},
  alert: async (spec: AlertSpec) => {alerts.push(spec); return "ok"}}} as unknown as Hub
let closed = 0
const close = () => {closed++}
let root: Renderer.ReactTestRenderer
const settle = () => new Promise(resolve => setTimeout(resolve, 0))
function reset() {
  selection = {deviceId: "ble-x3", nativeId: "native-x3", session: {}}
  associated = 0; selected = 0; granted = 0; closed = 0; grantedBefore = true
  searches = []; alerts = []
  associate = async () => "associated"
  snapshot = {pairing: {step: "idle"}, pairingProfile: "aios.device.rayneo-x3-pro", activeId: "ble-x3",
    devices: [{id: "ble-x3", name: "RayNeo X3 Pro-8953", profile: "aios.device.rayneo-x3-pro", phase: "connected"}]}
}
async function mount() {await act(async () => {root = Renderer.create(factory(close)); await settle()})}
async function unmount() {await act(async () => {root.unmount(); await settle()})}

reset()
openX3AudioPairing(hub)
await mount()
assert.equal(associated, 1); assert.equal(granted, 0); assert.equal(closed, 1)
await unmount()
console.log("PASS existing permission and automatic association close without a second Connect action")

reset(); grantedBefore = false
openX3AudioPairing(hub); await mount()
assert.equal(granted, 1); assert.equal(associated, 1); assert.equal(closed, 1)
await unmount()
console.log("PASS missing voice permission reuses HostPermissions before association")

reset(); associate = async () => "selection-required"
openX3AudioPairing(hub); await mount()
const choices = root.root.findAllByType("Press").filter(node => String(node.props.testID).startsWith("pair-x3-audio-"))
assert.equal(choices.length, 2)
assert(choices.every(node => String(node.props.accessibilityLabel).startsWith("RayNeo X3 Pro")))
await act(async () => {choices[0].props.onPress(); await settle()})
assert.equal(selected, 1); assert.equal(closed, 1)
await unmount()
console.log("PASS ambiguous inventory exposes only X3 choices; explicit recovery closes after selection")

reset()
let complete!: (result: string) => void
let current!: () => boolean
associate = value => {current = value; return new Promise(resolve => {complete = resolve})}
openX3AudioPairing(hub); await mount()
assert.equal(associated, 1); assert(current())
await unmount(); assert.equal(current(), false)
await act(async () => {complete("associated"); await settle()})
assert.equal(closed, 0)
console.log("PASS sheet dismissal invalidates pending association and ignores its late completion")

reset()
associate = value => {current = value; return new Promise(resolve => {complete = resolve})}
openX3AudioPairing(hub); await mount()
selection = {...selection!, session: {}}
assert.equal(current(), false)
await act(async () => {complete("associated"); await settle()})
assert.equal(closed, 0)
await unmount()
console.log("PASS changing selected session rejects late completion")

reset()
const meta = {id: "meta", name: "RB Meta Headliner", profile: "aios.device.meta-rayban", phase: "connected"}
snapshot = {pairing: {step: "connecting", candidate: meta, progress: .7}, pairingProfile: meta.profile, devices: [], activeId: meta.id}
openPairing(hub, {profile: "aios.device.meta-rayban"}); await mount()
const picture = root.root.findByType("GlassesArtwork")
assert.equal(picture.props.profile, meta.profile); assert.equal(picture.props.name, meta.name)
snapshot = {...snapshot, pairing: {step: "idle"}, devices: [meta]}
await act(async () => {root.update(factory(close)); await settle()})
await act(async () => {await settle()})
assert.equal(associated, 0); assert.equal(granted, 0); assert.equal(closed, 1)
await unmount()
console.log("PASS Meta candidate drives product image and Meta completion does not enter X3 association")

reset()
snapshot.pairing = {step: "searching"}
snapshot.devices = []
openPairing(hub, {profile: "aios.device.rayneo-x3-pro"}); await mount()
assert.equal(root.root.findAllByType("GlassesArtwork").length, 0)
assert(root.root.findAllByType("GlassesGlyph").length > 0)
await unmount()
console.log("PASS search has generic artwork before any device is discovered")

reset()
openPairing(hub, {add: true}); await mount()
const metaChoice = root.root.findAllByType("Press").find(node => node.props.testID === "pair-select-meta")!
assert.equal(metaChoice.props.accessibilityLabel, "Meta 系列，Ray-Ban Meta · Oakley Meta")
const info = root.root.findAllByType("Press").find(node => node.props.testID === "pair-select-meta-models")!
await act(async () => {info.props.onPress(); await settle()})
assert.equal(alerts.length, 1)
assert.equal(alerts[0].title, "Meta 系列支持型号")
assert(String(alerts[0].message).includes("Oakley Meta Vanguard"))
assert(String(alerts[0].message).includes("Meta Ray-Ban Display 暂不含屏幕显示"))
assert.deepEqual(alerts[0].actions.map(action => action.label), ["知道了"])
assert.deepEqual(searches, [])
assert.equal(associated, 0); assert.equal(selected, 0); assert.equal(granted, 0); assert.equal(closed, 0)
assert.equal(root.root.findAllByType("View").filter(node => node.props.testID === "pair-select-device").length, 1)
await act(async () => {metaChoice.props.onPress(); await settle()})
assert.deepEqual(searches, ["aios.device.meta-rayban"])
await unmount()
console.log("PASS Meta family info uses existing alert without search, permissions, association or dismiss; selection keeps original Meta profile")

reset()
openPairing(hub, {add: true}); await mount()
const x3Choice = root.root.findAllByType("Press").find(node => node.props.testID === "pair-select-x3")!
await act(async () => {x3Choice.props.onPress(); await settle()})
assert.deepEqual(searches, ["aios.device.rayneo-x3-pro"])
assert.equal(alerts.length, 0)
await unmount()
console.log("PASS X3 entry keeps its existing name and original selection profile")
