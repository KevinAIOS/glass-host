import React from "react"
import {ApiError} from "../data/api"
import type {ActionResult, ExperienceDetail, ExperienceRow, MyExperiences} from "../data/types"

// Run the actual screens and feedback helper; only native widgets and unrelated
// detail sections are substituted. Requests go through the existing runAction.
jest.mock("react-native", () => new Proxy(jest.requireActual("react-native"), {
  get: (native, key) => ["View", "Text", "Image", "Pressable"].includes(String(key)) ? key : Reflect.get(native, key),
}))
jest.mock("../components/OfflineBlock", () => ({OfflineBlock: () => null}))
jest.mock("../components/primitives", () => {
  const React = require("react")
  const container = (props: Record<string, unknown>) => React.createElement("View", props, props.children)
  return {
    Page: container, NavBack: () => null, Gap: () => null, EmptyState: container,
    BigTitle: () => null, SectionLabel: () => null, RowHint: container,
    Card: container, CardButton: container, BreathingDot: () => null,
    CheckGlyph: () => null, DevTag: () => null, ExperienceIcon: () => null,
    IconTile: () => null, ListRow: container, Pill: container, RowValue: container,
    Tag: () => null, glyphFor: () => "",
    HubSwitch: ({onChange, ...props}: {onChange(value: boolean): void}) => React.createElement("Switch", {...props, onValueChange: onChange}),
    Radio: ({on, ...props}: {on: boolean}) => React.createElement("Radio", {...props, accessibilityState: {checked: on}}),
  }
})
jest.mock("../data/installed-display", () => ({
  captureDisplayContext: () => mockContext,
  useInstalledExperiences: () => ({data: mockRows, cached: mockCached, loading: false, reload: mockReload}),
  confirmDisplayPermission: () => false,
  confirmDisplayUninstall: () => false,
}))
jest.mock("../data/source", () => ({hubSource: () => mockSource, useHubSource: () => mockSource, subscribeHubSource: () => () => {}}))
jest.mock("../data/account", () => ({currentSession: () => ({userId: mockContext.scope}), onSessionChange: () => () => {}}))
jest.mock("../data/device", () => ({useDevices: () => ({devices: []})}))
jest.mock("../activity-frames", () => ({latestFrame: () => undefined, subscribeLatestFrames: () => () => {}}))
jest.mock("../assistant-experience", () => ({activitySlug: () => "", packagedActivity: () => undefined}))
jest.mock("../screens/market/Market", () => ({iconUrlOf: () => undefined}))
jest.mock("../screens/experiences/Permissions", () => ({
  useExperienceDetail: () => ({data: mockDetail, cached: mockCached, loading: false, reload: mockReload}),
  isGranted: () => false, shortPermissionName: (value: string) => value, permissionStatus: {}, Gone: () => null,
}))
jest.mock("../screens/experiences/ActivityNow", () => ({
  NowText: () => null, ToolTimeline: () => null, usePackagedActivity: () => undefined,
  useWorkbenchState: () => ({}), workbench: () => ({}),
}))
jest.mock("../screens/experiences/RealtimeRunner", () => ({useStartError: () => undefined}))
jest.mock("../screens/context", () => ({useHub: () => ({
  nav: {state: {tab: "experiences", stacks: {experiences: [{name: "my-experiences"}]}}, back() {}, push() {}, root() {}},
  source: () => mockSource,
  act: (call: (confirmed: boolean) => Promise<ActionResult>) => require("../data/store").runAction(call, {confirm: mockConfirm, fail: mockFail}),
})}))

type Node = {props: {testID?: string; value?: boolean; disabled?: boolean; accessibilityState?: {checked?: boolean};
  onPress?(): void; onValueChange?(value: boolean): void}}
type Tree = {root: {findAllByType(type: string): Node[]}; update(element: React.ReactElement): void; unmount(): void}
const {act, create} = require("react-test-renderer") as {
  act(call: () => void | Promise<void>): Promise<void>
  create(element: React.ReactElement): Tree
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const {MyExperiences: MyExperiencesScreen} = require("../screens/experiences/MyExperiences")
const {ExperiencePage} = require("../screens/experiences/ExperiencePage")

const mockSetEnabled = jest.fn<Promise<ActionResult>, [string, boolean, boolean?]>()
const mockSource = {config: {kind: "http", baseUrl: "https://fixture.invalid"}, api: {setEnabled: mockSetEnabled, assets: async () => ({items: []})}}
let mockContext = {scope: "user-a", epoch: 0, revision: 0, source: mockSource}
let mockRows: MyExperiences
let mockDetail: ExperienceDetail
let mockCached = false
const mockReload = jest.fn<Promise<void>, []>()
const mockConfirm = jest.fn<Promise<boolean>, [unknown]>()
const mockFail = jest.fn<void, [string]>()
const row = (slug: string, mode: ExperienceRow["mode"], state: ExperienceRow["state"] = "installed"): ExperienceRow => ({slug, name: slug, mode, state})
const successful: ActionResult = {ok: true}
const confirmation: ActionResult = {ok: false, needs_confirm: {title: "停下正在运行的作品？", message: "原有确认文案", action_label: "停下"}}
const failure: ActionResult = {ok: false, error: {code: "aios.error.internal", message: "原有失败原因", retryable: true}}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no})
  return {promise, resolve, reject}
}
let tree: Tree | undefined
const listElement = () => React.createElement(MyExperiencesScreen, {route: {name: "my-experiences"}})
const detailElement = () => React.createElement(ExperiencePage, {route: {name: "experience", slug: mockDetail.slug}})
const control = (id: string, type = "Switch") => {
  const found = tree!.root.findAllByType(type).find(node => node.props.testID === id)
  if (!found) throw new Error(`missing ${id}`)
  return found.props
}
async function mount(element: React.ReactElement = listElement()) {await act(async () => {tree = create(element)})}
async function guardian(slug: string, value: boolean) {await act(async () => {control(`switch-${slug}`).onValueChange!(value)})}
async function realtime(slug: string) {await act(async () => {control(`radio-${slug}`, "Radio").onPress!()})}
const selected = (slug: string) => control(`radio-${slug}`, "Radio").accessibilityState!.checked


let epoch = 0
beforeEach(() => {
  mockSetEnabled.mockReset().mockResolvedValue(successful)
  mockReload.mockReset().mockResolvedValue(undefined)
  mockConfirm.mockReset().mockResolvedValue(false)
  mockFail.mockReset()
  mockContext = {scope: "user-a", epoch: ++epoch, revision: 0, source: mockSource}
  mockCached = false
  mockRows = {schema_version: "v1alpha", realtime: [row("r1", "realtime", "enabled"), row("r2", "realtime"), row("r3", "realtime")], guardian: [row("g1", "guardian"), row("g2", "guardian")]}
  mockDetail = {schema_version: "v1alpha", ...mockRows.guardian[0], developer: {developer_id: "test", name: "测试"}, description: "测试", permissions: [], reminders: [], outputs: []}
})
afterEach(async () => {if (tree) await act(async () => tree!.unmount()); tree = undefined})
async function leave() {await act(async () => tree!.unmount()); tree = undefined}
const value = (id = "switch-g1") => control(id).value
const detailTap = async (enabled: boolean) => {await act(async () => {control("exp-switch").onValueChange!(enabled)})}
const allOff = () => ["r1", "r2", "r3"].every(slug => !selected(slug))

test("pending guardian reverse taps immediately show the last choice and only send its final successor", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await guardian("g1", true)
  expect(value()).toBe(true); expect(control("switch-g1").disabled ?? false).toBe(false)
  for (const desired of [false, true, false]) {await guardian("g1", desired); expect(value()).toBe(desired)}
  expect(mockSetEnabled).toHaveBeenCalledTimes(1)
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(2)
  expect(mockSetEnabled).toHaveBeenLastCalledWith("g1", false, false)
  expect(value()).toBe(false)
  mockRows = {...mockRows, guardian: [row("g1", "guardian", "enabled"), mockRows.guardian[1]]}
  await act(async () => {tree!.update(listElement())})
  expect(value()).toBe(false)
  await act(async () => {last.resolve(successful)})
  expect(value()).toBe(false); expect(mockReload).not.toHaveBeenCalled()
})

test("on/off/on while the first on is pending coalesces to one successful write", async () => {
  const first = deferred<ActionResult>(); mockSetEnabled.mockReturnValue(first.promise)
  await mount()
  for (const desired of [true, false, true]) await guardian("g1", desired)
  expect(value()).toBe(true)
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(1); expect(value()).toBe(true)
})

test.each([false, true])("old enable failure preserves final desired value %s", async desired => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await guardian("g1", true); await guardian("g1", false)
  if (desired) await guardian("g1", true)
  await act(async () => {first.resolve(failure)})
  expect(value()).toBe(desired)
  expect(mockSetEnabled).toHaveBeenCalledTimes(desired ? 2 : 1)
  if (desired) await act(async () => {last.resolve(successful)})
  expect(mockFail).toHaveBeenCalledWith("原有失败原因")
})

test("guardians execute independently while each slug keeps one mutation in flight", async () => {
  const first = deferred<ActionResult>(), second = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await mount(); await guardian("g1", true); await guardian("g2", true); await guardian("g1", false)
  expect(mockSetEnabled).toHaveBeenCalledTimes(2)
  expect(value()).toBe(false); expect(value("switch-g2")).toBe(true)
  await act(async () => {first.resolve(failure); second.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(2)
})

test("a current failure rolls back to the last acknowledged value rather than the stale list", async () => {
  const request = deferred<ActionResult>()
  mockSetEnabled.mockResolvedValueOnce(successful).mockReturnValueOnce(request.promise)
  await mount(); await guardian("g1", true); await guardian("g1", false)
  expect(value()).toBe(false)
  await act(async () => {request.resolve(failure)})
  expect(value()).toBe(true)
})

test("network failure uses the existing prompt and rolls back", async () => {
  const request = deferred<ActionResult>(); mockSetEnabled.mockReturnValue(request.promise)
  await mount(); await guardian("g1", true)
  await act(async () => {request.reject(new ApiError("diagnostic", "offline"))})
  expect(value()).toBe(false); expect(mockFail).toHaveBeenCalledWith("连不上网，稍后再试")
})

test.each([false, true])("server confirmation and copy stay unchanged: answer=%s", async confirm => {
  const answer = deferred<boolean>(); mockConfirm.mockReturnValue(answer.promise)
  mockSetEnabled.mockResolvedValueOnce(confirmation).mockResolvedValueOnce(successful)
  await mount(); await realtime("r2")
  expect(selected("r1")).toBe(false); expect(selected("r2")).toBe(true)
  expect(mockConfirm).toHaveBeenCalledWith(confirmation.needs_confirm)
  await act(async () => {answer.resolve(confirm)})
  expect(selected("r1")).toBe(!confirm); expect(selected("r2")).toBe(confirm)
  expect(mockSetEnabled).toHaveBeenCalledTimes(confirm ? 2 : 1)
  if (confirm) expect(mockSetEnabled).toHaveBeenLastCalledWith("r2", true, true)
})

test("canceling an old confirmation does not erase a newer on intent", async () => {
  const answer = deferred<boolean>(), last = deferred<ActionResult>()
  mockConfirm.mockReturnValue(answer.promise)
  mockSetEnabled.mockResolvedValueOnce(confirmation).mockReturnValueOnce(last.promise)
  await mount(); for (const desired of [true, false, true]) await guardian("g1", desired)
  await act(async () => {answer.resolve(false)})
  expect(value()).toBe(true); expect(mockSetEnabled).toHaveBeenCalledTimes(2)
  expect(mockSetEnabled).toHaveBeenLastCalledWith("g1", true, false)
  await act(async () => {last.resolve(successful)})
})

test("realtime r2/r3/r2 returns to the in-flight selection without extra writes", async () => {
  const request = deferred<ActionResult>(); mockSetEnabled.mockReturnValue(request.promise)
  await mount(); for (const slug of ["r2", "r3", "r2"]) await realtime(slug)
  expect(selected("r1")).toBe(false); expect(selected("r2")).toBe(true); expect(selected("r3")).toBe(false)
  await act(async () => {request.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(1)
})

test("realtime only dispatches the final successor once the first request has finished", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await realtime("r2"); await realtime("r3")
  expect(mockSetEnabled).toHaveBeenCalledTimes(1)
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(2)
  expect(mockSetEnabled).toHaveBeenLastCalledWith("r3", true, false)
  expect(selected("r2")).toBe(false); expect(selected("r3")).toBe(true)
  await act(async () => {last.resolve(successful)})
})

test.each([true, false])("final realtime all-off stops the confirmed row after first success=%s", async success => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await realtime("r2"); await realtime("r3"); await realtime("r3")
  expect(allOff()).toBe(true)
  await act(async () => {first.resolve(success ? successful : failure)})
  expect(allOff()).toBe(true)
  expect(mockSetEnabled).toHaveBeenLastCalledWith(success ? "r2" : "r1", false, false)
  await act(async () => {last.resolve(successful)})
})

test("detail accepts reverse taps and preserves newer intent after an older failure", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(detailElement())
  for (const desired of [true, false, true]) {await detailTap(desired); expect(value("exp-switch")).toBe(desired)}
  expect(control("exp-switch").disabled ?? false).toBe(false)
  await act(async () => {first.resolve(failure)})
  expect(value("exp-switch")).toBe(true); expect(mockSetEnabled).toHaveBeenCalledTimes(2)
  await act(async () => {last.resolve(successful)})
  expect(mockReload).not.toHaveBeenCalled()
})

test("accepted final intent still finishes after leaving its screen", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await guardian("g1", true); await guardian("g1", false); await leave()
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(2); expect(mockSetEnabled).toHaveBeenLastCalledWith("g1", false, false)
  await act(async () => {last.resolve(successful)})
})

test("list-to-detail navigation shares one guardian worker", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await guardian("g1", true); await leave(); await mount(detailElement())
  expect(value("exp-switch")).toBe(true)
  await detailTap(false); expect(value("exp-switch")).toBe(false); expect(mockSetEnabled).toHaveBeenCalledTimes(1)
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenLastCalledWith("g1", false, false); expect(value("exp-switch")).toBe(false)
  await act(async () => {last.resolve(successful)})
})

test("completed work with no remaining view cannot mask live state when reopened", async () => {
  const request = deferred<ActionResult>()
  mockSetEnabled.mockReturnValue(request.promise)
  await mount(); await guardian("g1", true); await leave()
  await act(async () => {request.resolve(successful)})
  // The work finished while no screen observed it; a later external change is live.
  mockRows = {...mockRows, guardian: [row("g1", "guardian"), mockRows.guardian[1]]}
  await mount()
  expect(value()).toBe(false)
  expect(mockSetEnabled).toHaveBeenCalledTimes(1)
})

test("cross-screen realtime selected-then-off does not resurrect an older selection", async () => {
  const first = deferred<ActionResult>(), last = deferred<ActionResult>()
  mockSetEnabled.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await mount(); await realtime("r2"); await leave()
  mockDetail = {...mockDetail, ...mockRows.realtime[2]}; await mount(detailElement())
  await detailTap(true); await detailTap(false); expect(value("exp-switch")).toBe(false)
  await act(async () => {first.resolve(successful)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(2); expect(mockSetEnabled).toHaveBeenLastCalledWith("r2", false, false)
  expect(value("exp-switch")).toBe(false)
  await act(async () => {last.resolve(successful)})
})

test("off on an already-unselected detail row cannot disable another realtime row", async () => {
  mockDetail = {...mockDetail, ...mockRows.realtime[2]}; await mount(detailElement())
  await detailTap(false); expect(mockSetEnabled).not.toHaveBeenCalled()
})

test("cached rows hide controls and reject an old live handler", async () => {
  const request = deferred<ActionResult>(); mockSetEnabled.mockReturnValue(request.promise)
  await mount(); const stale = control("switch-g2").onValueChange!
  await guardian("g1", true); mockCached = true
  await act(async () => {tree!.update(listElement())})
  await act(async () => {stale(true)})
  expect(tree!.root.findAllByType("Switch")).toHaveLength(0)
  expect(tree!.root.findAllByType("Radio")).toHaveLength(0)
  expect(mockSetEnabled).toHaveBeenCalledTimes(1)
  await act(async () => {request.resolve(successful)})
})

test("account change drops feedback and prevents its final coalesced request", async () => {
  const request = deferred<ActionResult>(); mockSetEnabled.mockReturnValue(request.promise)
  await mount(); await guardian("g1", true); await guardian("g1", false)
  mockContext = {...mockContext, scope: "user-b", epoch: ++epoch}
  await act(async () => {tree!.update(listElement()); request.resolve(successful)})
  expect(value()).toBe(false); expect(mockSetEnabled).toHaveBeenCalledTimes(1)
})

test.each(["list", "detail"])("%s blocks confirmation retry after switching accounts", async screen => {
  const answer = deferred<boolean>(); mockConfirm.mockReturnValue(answer.promise)
  mockSetEnabled.mockResolvedValueOnce(confirmation).mockResolvedValueOnce(successful)
  await mount(screen === "list" ? listElement() : detailElement())
  if (screen === "list") await realtime("r2"); else await detailTap(true)
  mockContext = {...mockContext, scope: "user-b", epoch: ++epoch}
  await act(async () => {answer.resolve(true)})
  expect(mockSetEnabled).toHaveBeenCalledTimes(1); expect(mockFail).toHaveBeenCalledWith("没有成功，再试一次")
})

test("two mounted views retain feedback until both live snapshots agree", async () => {
  const {useEnabledFeedback} = require("../data/enabled-feedback")
  let a = row("g1", "guardian"), b = row("g1", "guardian")
  type Feedback = {on(item: ExperienceRow): boolean; run(toggle: unknown): void}
  let first!: Feedback, second!: Feedback
  function A() {first = useEnabledFeedback([a], false); return null}
  function B() {second = useEnabledFeedback([b], false); return null}
  await mount(React.createElement(A))
  let other!: Tree
  await act(async () => {other = create(React.createElement(B))})
  try {
    await act(async () => {first.run({slug:"g1",values:{g1:true},action:async()=>successful.ok})})
    a = row("g1", "guardian", "enabled")
    await act(async () => {tree!.update(React.createElement(A))})
    expect(second.on(b)).toBe(true)
    b = row("g1", "guardian", "enabled")
    await act(async () => {other.update(React.createElement(B))})
    // Once all views have agreed, future authoritative changes are visible.
    a = row("g1", "guardian")
    await act(async () => {tree!.update(React.createElement(A))})
    expect(first.on(a)).toBe(false)
  } finally {await act(async () => {other.unmount()})}
})

test("leaving a stale view releases feedback already synchronized by the remaining view", async () => {
  const {useEnabledFeedback} = require("../data/enabled-feedback")
  let rowA = row("g1", "guardian")
  const rowB = row("g1", "guardian")
  type Feedback = {on(item: ExperienceRow): boolean; run(toggle: unknown): void}
  let feedbackA!: Feedback
  function A() {feedbackA = useEnabledFeedback([rowA], false); return null}
  function B() {useEnabledFeedback([rowB], false); return null}
  await mount(React.createElement(A))
  let other!: Tree
  await act(async () => {other = create(React.createElement(B))})
  await act(async () => {feedbackA.run({slug:"g1",values:{g1:true},action:async()=>true})})
  rowA = row("g1", "guardian", "enabled")
  await act(async () => {tree!.update(React.createElement(A))})
  await act(async () => {other.unmount()})
  // A was already synchronized before B left. Later live changes must be visible.
  rowA = row("g1", "guardian")
  await act(async () => {tree!.update(React.createElement(A))})
  expect(feedbackA.on(rowA)).toBe(false)
})

test("real store performs one list GET per success and ignores late older refreshes", async () => {
  const {useEnabledFeedback} = require("../data/enabled-feedback")
  const {resetQueries, runAction} = require("../data/store")
  jest.doMock("../local-service-bridge", () => ({localIdentity: {get: () => "fixture-device"}}))
  jest.doMock("react-native-mmkv", () => {
    const values = new Map<string, string>()
    return {createMMKV: () => ({getString:(key:string)=>values.get(key),set:(key:string,value:string)=>values.set(key,value),remove:(key:string)=>values.delete(key),clearAll:()=>values.clear()})}
  })
  const {useInstalledExperiences} = jest.requireActual("../data/installed-display")
  resetQueries()
  const reads: {pending: ReturnType<typeof deferred<MyExperiences>>; enabled: boolean}[] = []
  let serverOn = false, writes = 0
  type Feedback = {on(item: ExperienceRow): boolean; run(toggle: unknown): void}
  let current!: {mine: {data?: MyExperiences}; feedback: Feedback}
  const api = mockSource.api as typeof mockSource.api & {experiences():Promise<MyExperiences>;experience():Promise<ExperienceDetail>}
  api.experiences = () => {const pending=deferred<MyExperiences>();reads.push({pending,enabled:serverOn});return pending.promise}
  api.experience = async () => mockDetail
  const result = (enabled: boolean): MyExperiences => ({schema_version:"v1alpha",realtime:[],guardian:[row("g1","guardian",enabled?"enabled":"installed")]})
  const post = async () => {writes++;serverOn=!serverOn;return successful}
  function Probe() {const mine=useInstalledExperiences();const feedback=useEnabledFeedback(mine.data?.guardian??[],mine.cached);current={mine,feedback};return null}
  await mount(React.createElement(Probe))
  expect(reads).toHaveLength(1)
  await act(async () => {reads[0].pending.resolve(result(false))})
  for(let index=0;index<10;index++) await act(async () => {
    current.feedback.run({slug:"g1",values:{g1:index%2===0},action:()=>runAction(post,{confirm:mockConfirm,fail:mockFail})})
  })
  expect(writes).toBe(10);expect(reads).toHaveLength(11)
  await act(async () => {reads[10].pending.resolve(result(false))})
  await act(async () => {for(let index=1;index<10;index++)reads[index].pending.resolve(result(reads[index].enabled))})
  expect(current.mine.data!.guardian[0].state).toBe("installed")
  expect(current.feedback.on(current.mine.data!.guardian[0])).toBe(false)
  expect(mockReload).not.toHaveBeenCalled()
})
