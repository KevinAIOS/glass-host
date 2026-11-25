import React from "react"
import {ApiError} from "../data/api"
import type {ActionResult, AssetsPage, ExperienceDetail, ExperienceRow, Home as HomeData, PermissionRow, Reader as ReaderData} from "../data/types"
import type {HubRoute, HubTab} from "../screens/routes"

type RenderedNode = {props: {testID?: string; onPress?: () => void; onChangeText?: (text: string) => void; onFocus?: () => void; value?: string;
  disabled?: boolean; accessibilityRole?: string; children?: React.ReactNode}}
type Renderer = {
  root: {findAllByType(type: string): RenderedNode[]}
  toJSON(): unknown
  update(element: React.ReactElement): void
  unmount(): void
}
const {act, create} = require("../../../node_modules/react-test-renderer") as {
  act(callback: () => void | Promise<void>): Promise<void>
  create(element: React.ReactElement): Renderer
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const animation = () => ({start() {}, stop() {}})
function NativePressable({children, ...props}: {children?: React.ReactNode | ((state: {pressed: boolean}) => React.ReactNode); [key: string]: unknown}) {
  return React.createElement("Pressable", props, typeof children === "function" ? children({pressed: false}) : children)
}
class AnimatedValue {
  constructor(public value = 0) {}
  setValue(value: number) {this.value = value}
  interpolate() {return this}
}
jest.doMock("react-native", () => new Proxy({
  View: "View", Text: "Text", Pressable: NativePressable, ScrollView: "ScrollView",
  Image: "Image", TextInput: "TextInput", Switch: "Switch", ActivityIndicator: "ActivityIndicator",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Animated: {View: "Animated.View", Text: "Animated.Text", Value: AnimatedValue,
    timing: animation, spring: animation, sequence: animation, parallel: animation, loop: animation},
  Easing: {linear: (value: number) => value, bezier: () => (value: number) => value},
  Platform: {OS: "android", select: (choices: Record<string, unknown>) => choices.android ?? choices.default},
  StyleSheet: {create: <T,>(styles: T) => styles, flatten: (style: unknown) => style, hairlineWidth: 0.5},
  Keyboard: {dismiss() {}},
  Share: {share: async () => ({action: "sharedAction"})},
  AccessibilityInfo: {isReduceMotionEnabled: async () => true, addEventListener: () => ({remove() {}})},
  useWindowDimensions: () => ({width: 390, height: 844, scale: 3, fontScale: 1}),
  useColorScheme: () => "light",
}, {get: (stubs, key) => key in stubs ? stubs[key as keyof typeof stubs] : jest.requireActual("react-native")[key]}))
jest.doMock("react-native-svg", () => ({
  __esModule: true, default: "Svg", Svg: "Svg", Circle: "Circle", Path: "Path", Rect: "Rect", SvgXml: "SvgXml",
}))
// Public candidate: vendor renders and provider logos were removed (changes/TREATMENTS.md); mock what ships.
for (const asset of ["launcher/avatar.png", "glasses/generic-glasses.png"])
  jest.doMock(`../../../assets/aios/${asset}`, () => ({default: 1}))
jest.doMock("expo-localization", () => ({getLocales: () => [{languageCode: "zh"}]}))
jest.doMock("expo-haptics", () => ({impactAsync: async () => {}, ImpactFeedbackStyle: {Light: "light"}}))
jest.doMock("expo-audio", () => ({createAudioPlayer: () => ({play() {}, pause() {}, release() {}})}))
jest.doMock("../../../modules/engine/src/stores/settings", () => ({
  SETTINGS: new Proxy<Record<string, {key: string}>>({}, {get: (_target, key) => ({key: String(key)})}),
  useSetting: () => [undefined, () => {}],
}))

const offline = new ApiError("连不上网", "offline")
const realtime: ExperienceRow = {slug: "bilibili-taste", name: "B站品味锐评", mode: "realtime", state: "installed"}
const guardian: ExperienceRow = {slug: "pill-reminder", name: "记得吃药", mode: "guardian", state: "installed", trigger_summary: "看到药盒"}
const grants: PermissionRow[] = [
  {permission: "aios.permission.camera", name: "眼镜摄像头", purpose: "看你在做什么", state: "while_running"},
  {permission: "aios.permission.microphone", name: "眼镜麦克风", purpose: "听你说话", state: "this_time"},
  {permission: "aios.permission.location", name: "位置", purpose: "判断你在哪里", state: "not_allowed"},
]
function detail(slug: string): ExperienceDetail {
  const row = slug === guardian.slug ? guardian : realtime
  return {schema_version: "v1alpha", ...row, developer: {developer_id: "dev-fixture", name: "开发者"},
    description: "上次同步到手机的作品介绍", reminders: ["发现变化时提醒"], outputs: declaredOutputs as ExperienceDetail["outputs"], permissions: grants,
    when_no_display: {choice: "voice", options: ["voice", "phone_notification", "hold"]}}
}
let listCached = true
let realtimeState: ExperienceRow["state"] = "installed"
let includeInstalledGuardian = true
let detailCached = true
let permissionCached = true
let listNeeds: "permission" | undefined
let homeHasError = true
let homeDisplayCached = false
let homeLive: HomeData | undefined
let homeRecent: {text: string; meta: string; at: number}[] = []
let readerView: ReaderData | undefined
let homeFailure = offline
let cachedFailure = offline
let marketFailure: ApiError | undefined
let marketSearchFailure = false
let activeTab: HubTab = "experiences"
let declaredOutputs: unknown[] = []
let experienceOutputs: AssetsPage | undefined
let experienceOutputsError: ApiError | undefined
let experienceOutputsLoading = false
let retryCalls = 0
let actionCalls = 0
let mutationCalls = 0
let sheetCalls = 0
let displayScope = "fixture-account-backend"
let displayEpoch = 0
let runRealActions = false
let confirmAnswer: () => Promise<boolean> = async () => false
let stopAnswer: (confirmed: boolean) => Promise<ActionResult> = async () => ({ok: true})
const failures: string[] = []
const stopRequests: {kind: "running" | "waiting"; slug: string; confirmed: boolean}[] = []
const navigation: HubRoute[] = []
const reload = async () => {retryCalls++}
const query = <T,>(data: T, cached = true) => ({data, cached, error: cached ? cachedFailure : undefined, loading: false, reload})
jest.doMock("../data/installed-display", () => ({
  useInstalledExperiences: () => query({schema_version: "v1alpha", realtime: [{...realtime, state: realtimeState, ...(listNeeds ? {needs: listNeeds} : {})}], guardian: includeInstalledGuardian ? [guardian] : []}, listCached),
  useInstalledDetail: (slug: string) => query(detail(slug), detailCached),
  useInstalledPermissions: () => query(grants, permissionCached),
  useInstalledPrivacySummary: () => query({schema_version: "v1alpha", items: []}),
  captureDisplayContext: () => ({scope: displayScope, epoch: displayEpoch, source}),
  confirmDisplayPermission: () => {mutationCalls++; return false},
  confirmDisplayInstall: () => {mutationCalls++; return false},
  confirmDisplayUninstall: () => {mutationCalls++; return false},
}))
const source = {config: {kind: "http", baseUrl: "https://fixture.invalid"}, api: {
  stop: async (slug: string, confirmed: boolean) => {stopRequests.push({kind: "running", slug, confirmed}); return stopAnswer(confirmed)},
  setEnabled: async (slug: string, _enabled: boolean, confirmed: boolean) => {stopRequests.push({kind: "waiting", slug, confirmed}); return stopAnswer(confirmed)},
}, extras: {}, fake: {}}
jest.doMock("../data/source", () => ({
  hubSource: () => source, useHubSource: () => source, subscribeHubSource: () => () => {},
}))
jest.doMock("../data/account", () => ({
  currentSession: () => ({userId: "fixture-user", phone: "13800000000"}),
  rememberedCallName: () => "Kevin", rememberCallName() {},
}))
jest.doMock("../data/store", () => ({
  invalidate() {},
  useQuery: (key: string | null) => {
    if (key?.startsWith("assets:experience:")) return {data: experienceOutputs, error: experienceOutputsError, loading: experienceOutputsLoading, reload}
    if (key?.startsWith("asset:") && readerView) return {data: readerView, error: undefined, loading: false, reload}
    if (key === "assets:all" && readerView) return {data: {items: []}, error: undefined, loading: false, reload}
    if (key?.startsWith("market:")) {
      const searching = !key.endsWith(":")
      const error = marketFailure && searching === marketSearchFailure ? marketFailure : undefined
      return {data: error ? undefined : {schema_version: "v1alpha", items: []}, error, loading: false, reload}
    }
    return {data: undefined, error: undefined, loading: false, reload}
  },
}))
jest.doMock("../data/device", () => ({
  useDevices: () => ({devices: [], active: undefined, activeId: undefined, pairing: {step: "idle"}}),
  deviceGateway: () => ({search() {}, snapshot: () => ({pairing: {step: "idle"}}), cancelPairing() {}}),
  companionApp: () => undefined,
}))
jest.doMock("../screens/context", () => ({useHub: () => ({
  nav: {state: {tab: activeTab, stacks: {experiences: [{name: "home"}, {name: "experience", slug: realtime.slug}]}},
    push: (route: HubRoute) => navigation.push(route), back() {}, root() {}, openAccount() {}},
  source: () => source,
  act: async (call: (confirmed: boolean) => Promise<ActionResult>) => {
    actionCalls++
    if (!runRealActions) return false
    const {runAction} = jest.requireActual("../data/store") as typeof import("../data/store")
    return runAction(call, {confirm: () => confirmAnswer(), fail: message => {failures.push(message)}})
  },
  overlay: {sheet() {sheetCalls++}, alert: async () => {}, confirm: async () => false},
})}))

jest.doMock("react-native-share", () => ({__esModule: true, default: {open: async () => ({success: true})}}))
jest.doMock("../data/home-cache", () => ({useHomeDisplay: () => ({
  data: homeLive && {...homeLive, recent: homeLive.recent ?? homeRecent.map(row => ({text: row.text, experience_name: row.meta, at: row.at}))},
  cached: homeDisplayCached,
  error: homeHasError && (!homeLive || homeDisplayCached) ? homeFailure : undefined,
  loading: !homeHasError && (!homeLive || homeDisplayCached), reload,
})}))

const {MyExperiences} = require("../screens/experiences/MyExperiences") as typeof import("../screens/experiences/MyExperiences")
const {ExperiencePage} = require("../screens/experiences/ExperiencePage") as typeof import("../screens/experiences/ExperiencePage")
const {Permissions} = require("../screens/experiences/Permissions") as typeof import("../screens/experiences/Permissions")
const {PermissionEdit} = require("../screens/experiences/PermissionEdit") as typeof import("../screens/experiences/PermissionEdit")
const {Home} = require("../screens/Home") as typeof import("../screens/Home")
const {Market} = require("../screens/market/Market") as typeof import("../screens/market/Market")
const {Apps} = require("../screens/apps/Apps") as typeof import("../screens/apps/Apps")
const {Reader} = require("../screens/assets/Reader") as typeof import("../screens/assets/Reader")

beforeEach(() => {
  listCached = detailCached = permissionCached = true
  realtimeState = "installed"
  includeInstalledGuardian = true
  listNeeds = undefined
  homeHasError = true
  homeDisplayCached = false
  homeLive = readerView = undefined
  homeRecent = []
  homeFailure = cachedFailure = offline
  marketFailure = undefined
  marketSearchFailure = false
  activeTab = "experiences"
  declaredOutputs = []
  experienceOutputs = undefined
  experienceOutputsError = undefined
  experienceOutputsLoading = false
  retryCalls = 0
  actionCalls = mutationCalls = 0
  sheetCalls = 0
  displayScope = "fixture-account-backend"
  displayEpoch = 0
  runRealActions = false
  confirmAnswer = async () => false
  stopAnswer = async () => ({ok: true})
  failures.length = stopRequests.length = 0
  navigation.length = 0
})

for (const [tab, Screen] of [["market", Market], ["apps", Apps]] as const) {
  test(`${tab} keeps a search for detail navigation and clears it after leaving the tab`, async () => {
    activeTab = tab
    const route: HubRoute = {name: tab}
    const element = () => React.createElement(Screen, {route})
    const tree = await render(element())
    const input = () => tree.root.findAllByType("TextInput").find(node => node.props.testID === `${tab}-search`)
    try {
      await act(async () => {
        input()?.props.onFocus?.()
        input()?.props.onChangeText?.("药盒")
      })
      expect(input()?.props.value).toBe("药盒")
      expect(controls(tree, ["search-cancel"])).toHaveLength(1)
      // The kept root also renders while a detail is on top of the same tab.
      await act(async () => {tree.update(element())})
      expect(input()?.props.value).toBe("药盒")
      activeTab = "assets"
      await act(async () => {tree.update(element())})
      activeTab = tab
      await act(async () => {tree.update(element())})
      expect(input()?.props.value).toBe("")
      expect(shown(tree)).not.toContain("没找到「")
      expect(controls(tree, ["search-cancel"])).toHaveLength(0)
    } finally {await act(async () => tree.unmount())}
  })
}

const declaredOutput = {key: "weekly-report", format: "report", title: "声明的周报占位"}
const savedOutput = {output_id: "out_saved001", format: "list" as const, title: "真正保存的产出", created_at: 1790000000000,
  experience: {slug: guardian.slug, name: guardian.name}}

test("Experience uses saved Assets instead of a package declaration and opens the matching Reader", async () => {
  detailCached = false
  declaredOutputs = [declaredOutput]
  experienceOutputs = {schema_version: "v1alpha", items: [savedOutput]}
  const tree = await render(React.createElement(ExperiencePage, {route: {name: "experience", slug: guardian.slug}}))
  try {
    expect(shown(tree)).toContain(savedOutput.title)
    expect(shown(tree)).not.toContain(declaredOutput.title)
    expect(controls(tree, ["output-undefined"])).toHaveLength(0)
    await press(tree, `output-${savedOutput.output_id}`)
    expect(navigation).toEqual([{name: "reader", outputId: savedOutput.output_id, from: guardian.name}])

    readerView = {schema_version: "v1alpha", output_id: savedOutput.output_id, experience: savedOutput.experience, cited: {},
      output: {schema_version: "v1alpha", format: "list", title: savedOutput.title, body: {items: [{text: "保存的正文"}]}}}
    await act(async () => {tree.update(React.createElement(Reader, {route: navigation[0]}))})
    expect(shown(tree)).toContain("保存的正文")
    expect(shown(tree)).not.toContain("这份产出已经删掉了")
  } finally {await act(async () => tree.unmount())}
})

test("Experience presents a pending Assets read, an empty saved list and retryable errors without declaration placeholders", async () => {
  detailCached = false
  declaredOutputs = [declaredOutput]
  experienceOutputsLoading = true
  const element = () => React.createElement(ExperiencePage, {route: {name: "experience", slug: guardian.slug} as HubRoute})
  const tree = await render(element())
  try {
    expect(shown(tree)).toContain("正在读取产出…")
    expect(shown(tree)).not.toContain(declaredOutput.title)
    experienceOutputsLoading = false
    experienceOutputs = {schema_version: "v1alpha", items: []}
    await act(async () => {tree.update(element())})
    expect(shown(tree)).toContain("还没有保存的产出。")
    expect(controls(tree, ["output-undefined"])).toHaveLength(0)
    experienceOutputsError = new ApiError("internal server path", "server", 500)
    await act(async () => {tree.update(element())})
    expect(shown(tree)).toContain("服务暂时不可用")
    expect(shown(tree)).not.toContain("还没有保存的产出。")
    expect(shown(tree)).not.toContain("internal server path")
    await press(tree, "retry-experience-outputs")
    expect(retryCalls).toBe(1)
    experienceOutputsError = undefined
    experienceOutputs = {schema_version: "v1alpha", items: [savedOutput]}
    await act(async () => {tree.update(element())})
    expect(controls(tree, [`output-${savedOutput.output_id}`])).toHaveLength(1)
    experienceOutputs = {schema_version: "v1alpha", items: []}
    await act(async () => {tree.update(element())})
    expect(controls(tree, [`output-${savedOutput.output_id}`])).toHaveLength(0)
  } finally {await act(async () => tree.unmount())}
})
const shown = (tree: Renderer) => JSON.stringify(tree.toJSON())
function textOf(value: React.ReactNode): string {
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (Array.isArray(value)) return value.map(textOf).join("")
  if (React.isValidElement<{children?: React.ReactNode}>(value)) return textOf(value.props.children)
  return ""
}
const controls = (tree: Renderer, ids: string[]) => tree.root.findAllByType("Pressable")
  .filter(node => ids.includes(node.props.testID ?? ""))
async function press(tree: Renderer, id: string) {
  const button = controls(tree, [id])[0]
  if (!button?.props.onPress) throw new Error(`Missing enabled button: ${id}`)
  await act(async () => {button.props.onPress?.()})
}
async function render(element: React.ReactElement) {
  let tree!: Renderer
  await act(async () => {tree = create(element)})
  return tree
}

test("cached installed list remains navigable without live-state labels or switches", async () => {
  const tree = await render(React.createElement(MyExperiences, {route: {name: "my-experiences"}}))
  try {
    expect(shown(tree)).toContain(realtime.name)
    expect(shown(tree)).toContain(guardian.name)
    expect(shown(tree)).toContain("运行状态待同步")
    expect(shown(tree)).not.toContain("开着")
    expect(controls(tree, [`radio-${realtime.slug}`])).toHaveLength(0)
    expect(tree.root.findAllByType("Switch")).toHaveLength(0)
    await press(tree, `exp-${realtime.slug}`)
    expect(navigation).toEqual([{name: "experience", slug: realtime.slug}])
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("cached detail shows installation and read-only permissions instead of an active run or management controls", async () => {
  const tree = await render(React.createElement(ExperiencePage, {route: {name: "experience", slug: realtime.slug}}))
  try {
    expect(shown(tree)).toContain("上次同步到手机的作品介绍")
    expect(shown(tree)).toContain("已安装 · 运行状态待同步")
    expect(shown(tree)).not.toContain("任务运行中")
    expect(tree.root.findAllByType("Switch")).toHaveLength(0)
    expect(controls(tree, ["exp-switch", "uninstall", "grant-permission", "stop-experience-run", "no-display-phone_notification"])).toHaveLength(0)
    await press(tree, "perm-aios.permission.camera")
    expect(navigation).toEqual([{name: "permission", slug: realtime.slug, permission: "aios.permission.camera"}])
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("cached permission list permits inspection without claiming that old grants are currently in use", async () => {
  const tree = await render(React.createElement(Permissions, {route: {name: "permissions", slug: realtime.slug}}))
  try {
    expect(shown(tree)).toContain("已确认的权限")
    expect(shown(tree)).toContain("当前使用情况待同步")
    expect(shown(tree)).not.toContain("正在用")
    await press(tree, "perm-aios.permission.microphone")
    expect(navigation).toEqual([{name: "permission", slug: realtime.slug, permission: "aios.permission.microphone"}])
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("cached single permission preserves the recorded choice but exposes no grant or revoke controls", async () => {
  const tree = await render(React.createElement(PermissionEdit, {route: {name: "permission", slug: realtime.slug, permission: "aios.permission.microphone"}}))
  try {
    expect(shown(tree)).toContain("不代表现在仍有效")
    expect(shown(tree)).toContain("只在这次")
    expect(controls(tree, ["perm-opt-allowed", "perm-opt-while_running", "perm-opt-this_time", "revoke"])).toHaveLength(0)
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("offline Home retains the installed-count entrance while discarding previous running cards", async () => {
  const tree = await render(React.createElement(Home))
  try {
    expect(shown(tree)).toContain("我的 Experience")
    expect(shown(tree)).toContain("运行状态待同步")
    expect(shown(tree)).not.toContain("不应显示的旧运行")
    expect(shown(tree)).toContain('"children":["2"]')
    await press(tree, "open-my-experiences")
    expect(navigation).toEqual([{name: "my-experiences"}])
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("cached Home keeps the full display page while refreshing and after a refresh error", async () => {
  homeDisplayCached = true
  homeHasError = false
  homeLive = {schema_version: "v1alpha", device: {state: "none"},
    needs_you: {count: 1, items: [{item_id: "cached-permission", experience_name: "记得吃药", question: "允许相机？", created_at: 1000}]},
    happening: [], guarding: [{...guardian, state: "enabled"}],
    recent: [{text: "已保存的吃药提醒", experience_name: "记得吃药", at: Date.now(), output_id: "cached-reminder"}]}
  const tree = await render(React.createElement(Home))
  try {
    for (const text of ["需要你", "允许相机？", "守候中", "记得吃药", "刚刚发生", "已保存的吃药提醒", "我的 Experience"])
      expect(shown(tree)).toContain(text)
    expect(shown(tree)).not.toContain("正在发生")
    expect(shown(tree)).not.toContain("连不上网")
    await press(tree, `guard-${guardian.slug}`)
    expect(navigation).toEqual([{name: "experience", slug: guardian.slug}])

    homeHasError = true
    await act(async () => {tree.update(React.createElement(Home))})
    for (const text of ["允许相机？", "守候中", "已保存的吃药提醒", "我的 Experience", "连不上网"])
      expect(shown(tree)).toContain(text)
    expect(shown(tree)).not.toContain("正在发生")
    await press(tree, "retry")
    expect(retryCalls).toBe(1)
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("Home with an initially empty device list waits for an explicit connection action", async () => {
  const tree = await render(React.createElement(Home))
  try {
    expect(sheetCalls).toBe(0)
    await act(async () => {tree.update(React.createElement(Home))})
    expect(sheetCalls).toBe(0)
    await press(tree, "pair-first")
    expect(sheetCalls).toBe(1)
  } finally {await act(async () => tree.unmount())}
})

test("a live list cannot reintroduce a grant button into a cached detail", async () => {
  listCached = false
  listNeeds = "permission"
  const tree = await render(React.createElement(ExperiencePage, {route: {name: "experience", slug: realtime.slug}}))
  try {
    expect(shown(tree)).toContain("已安装 · 运行状态待同步")
    expect(controls(tree, ["grant-permission", "uninstall", "exp-switch"])).toHaveLength(0)
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("cold Home exposes cached installations while the first live request is still pending", async () => {
  homeHasError = false
  const tree = await render(React.createElement(Home))
  try {
    expect(shown(tree)).toContain("我的 Experience")
    expect(shown(tree)).toContain("运行状态待同步")
    expect(shown(tree)).not.toContain("连不上网")
    await press(tree, "open-my-experiences")
    expect(navigation).toEqual([{name: "my-experiences"}])
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("online installed lists keep their existing switch controls until their data becomes cached", async () => {
  listCached = false
  const tree = await render(React.createElement(MyExperiences, {route: {name: "my-experiences"}}))
  try {
    expect(controls(tree, [`radio-${realtime.slug}`])).toHaveLength(1)
    expect(tree.root.findAllByType("Switch")).toHaveLength(1)
    listCached = true
    await act(async () => {tree.update(React.createElement(MyExperiences, {route: {name: "my-experiences"}}))})
    expect(controls(tree, [`radio-${realtime.slug}`])).toHaveLength(0)
    expect(tree.root.findAllByType("Switch")).toHaveLength(0)
    expect(shown(tree)).not.toContain("开着")
  } finally {await act(async () => tree.unmount())}
})

for (const [status, title] of [[500, "服务暂时不可用"], [401, "请先登录"]] as const) {
  test(`Home presents HTTP ${status} using its actual error category`, async () => {
    homeFailure = new ApiError("CloudBase returned 401 at /opt/private/credentials.json", "server", status)
    const tree = await render(React.createElement(Home))
    try {
      expect(shown(tree)).toContain(title)
      expect(shown(tree)).not.toContain("连不上网")
      expect(shown(tree)).not.toContain("credentials.json")
      await press(tree, "retry")
      expect(retryCalls).toBe(1)
    } finally {await act(async () => tree.unmount())}
  })

  for (const searching of [false, true]) {
    test(`Market ${searching ? "search" : "list"} presents HTTP ${status} instead of a blank or network error`, async () => {
      marketFailure = new ApiError("CloudBase 401 internal-token", "server", status)
      marketSearchFailure = searching
      const tree = await render(React.createElement(Market, {route: {name: "market"}}))
      try {
        if (searching) {
          const field = tree.root.findAllByType("TextInput").find(node => node.props.testID === "market-search")
          if (!field?.props.onChangeText) throw new Error("Market search input is missing")
          await act(async () => {field.props.onChangeText?.("药盒")})
        }
        expect(shown(tree)).toContain(title)
        expect(shown(tree)).not.toContain("连不上网")
        expect(shown(tree)).not.toContain("internal-token")
        expect(controls(tree, ["empty-action"])).toHaveLength(1)
        await press(tree, "empty-action")
        expect(retryCalls).toBeGreaterThan(0)
        expect(actionCalls + mutationCalls).toBe(0)
      } finally {await act(async () => tree.unmount())}
    })
  }
}

test("a cached installation list retains its contents and retry entry when its refresh fails on the server", async () => {
  cachedFailure = new ApiError("CloudBase HTTP 401 /opt/private/server.json", "server", 500)
  const tree = await render(React.createElement(MyExperiences, {route: {name: "my-experiences"}}))
  try {
    expect(shown(tree)).toContain("服务暂时不可用")
    expect(shown(tree)).not.toContain("连不上网")
    expect(shown(tree)).not.toContain("server.json")
    expect(shown(tree)).toContain(realtime.name)
    expect(shown(tree)).toContain(guardian.name)
    expect(controls(tree, ["retry"])[0]?.props.disabled ?? false).toBe(false)
    await press(tree, "retry")
    expect(retryCalls).toBe(1)
    expect(actionCalls + mutationCalls).toBe(0)
  } finally {await act(async () => tree.unmount())}
})

test("Home recent entries use their timestamps even when the Experience is named social assistance", async () => {
  const originalNow = Date.now
  Date.now = () => new Date(2026, 9, 13, 12, 0).getTime()
  homeLive = {schema_version: "v1alpha", device: {state: "none"}, needs_you: {count: 0, items: []}, happening: [], guarding: []}
  homeRecent = [
    {text: "昨天的见面记录", meta: "社交辅助", at: new Date(2026, 9, 12, 10, 0).getTime()},
    {text: "今天的会议记录", meta: "会议理解", at: new Date(2026, 9, 13, 11, 57).getTime()},
  ]
  let tree: Renderer | undefined
  try {
    tree = await render(React.createElement(Home))
    const texts = tree.root.findAllByType("Text").map(node => textOf(node.props.children))
    expect(texts).toContain("社交辅助 · 昨天")
    expect(texts).toContain("会议理解 · 3 分钟前")
    expect(texts).not.toContain("社交辅助 · 今天")
    expect(shown(tree)).toContain("昨天的见面记录")
    expect(shown(tree)).toContain("今天的会议记录")
  } finally {
    if (tree) await act(async () => tree?.unmount())
    Date.now = originalNow
  }
})

test("Home shows only the first three recent entries, followed by My Experiences", async () => {
  homeLive = {schema_version: "v1alpha", device: {state: "none"}, needs_you: {count: 0, items: []}, happening: [], guarding: []}
  homeRecent = Array.from({length: 5}, (_, index) => ({text: `最近记录${index + 1}`, meta: "记得吃药", at: Date.now() - index * 60_000}))
  const original = JSON.stringify(homeRecent)
  const tree = await render(React.createElement(Home))
  try {
    const texts = tree.root.findAllByType("Text").map(node => textOf(node.props.children))
    expect(texts).toContain("刚刚发生")
    expect(texts.filter(text => text.startsWith("最近记录"))).toEqual(["最近记录1", "最近记录2", "最近记录3"])
    expect(texts.indexOf("最近记录3")).toBeLessThan(texts.indexOf("我的 Experience"))
    expect(texts).toContain("到底了")
    expect(texts).not.toContain("更多")
    expect(JSON.stringify(homeRecent)).toBe(original)
  } finally {await act(async () => tree.unmount())}
})

test("Home still hides recent entries when only one Experience is installed", async () => {
  includeInstalledGuardian = false
  homeLive = {schema_version: "v1alpha", device: {state: "none"}, needs_you: {count: 0, items: []}, happening: [], guarding: []}
  homeRecent = [{text: "不应出现的最近记录", meta: "会议理解", at: Date.now()}]
  const tree = await render(React.createElement(Home))
  try {
    const texts = tree.root.findAllByType("Text").map(node => textOf(node.props.children))
    expect(texts).not.toContain("刚刚发生")
    expect(texts).not.toContain("不应出现的最近记录")
    expect(texts).toContain("我的 Experience")
  } finally {await act(async () => tree.unmount())}
})

function delayed<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {resolve = done})
  return {promise, resolve}
}
const stopConfirmation: ActionResult = {ok: false, needs_confirm: {title: "停下？", message: "停止这个 Experience", action_label: "停下"}}
function homeWithStopCard(kind: "running" | "waiting") {
  runRealActions = true
  listCached = false
  homeHasError = false
  realtimeState = kind === "waiting" ? "enabled" : "installed"
  homeLive = {schema_version: "v1alpha", device: {state: "none"}, needs_you: {count: 0, items: []}, guarding: [],
    happening: kind === "running" ? [{slug: realtime.slug, name: realtime.name, mode: "realtime", started_at: Date.now(), status_line: "正在记录"}] : []}
}
for (const kind of ["running", "waiting"] as const) {
  test(`Home ${kind} stop changes before the confirmed request returns and restores on failure`, async () => {
    homeWithStopCard(kind)
    const confirmation = delayed<boolean>()
    const secondReply = delayed<ActionResult>()
    confirmAnswer = () => confirmation.promise
    stopAnswer = async confirmed => confirmed ? secondReply.promise : stopConfirmation
    const tree = await render(React.createElement(Home))
    try {
      await press(tree, `stop-${realtime.slug}`)
      expect(stopRequests).toEqual([{kind, slug: realtime.slug, confirmed: false}])
      expect(shown(tree)).not.toContain("正在停下…")
      await act(async () => {confirmation.resolve(true); await confirmation.promise})
      expect(shown(tree)).toContain("正在停下…")
      const button = controls(tree, [`stop-${realtime.slug}`])[0]
      expect(button.props.disabled).toBe(true)
      await press(tree, `stop-${realtime.slug}`)
      expect(stopRequests).toEqual([{kind, slug: realtime.slug, confirmed: false}, {kind, slug: realtime.slug, confirmed: true}])
      await act(async () => {secondReply.resolve({ok: false, error: {code: "aios.error.internal", message: "停止失败，请重试", retryable: true}}); await secondReply.promise})
      expect(shown(tree)).not.toContain("正在停下…")
      expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled ?? false).toBe(false)
      expect(failures).toEqual(["停止失败，请重试"])
    } finally {await act(async () => tree.unmount())}
  })

  test(`Home ${kind} stop cancellation leaves the card unchanged and sends no confirmed request`, async () => {
    homeWithStopCard(kind)
    const confirmation = delayed<boolean>()
    confirmAnswer = () => confirmation.promise
    stopAnswer = async () => stopConfirmation
    const tree = await render(React.createElement(Home))
    try {
      await press(tree, `stop-${realtime.slug}`)
      await act(async () => {confirmation.resolve(false); await confirmation.promise})
      expect(stopRequests).toEqual([{kind, slug: realtime.slug, confirmed: false}])
      expect(shown(tree)).not.toContain("正在停下…")
      expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled ?? false).toBe(false)
      expect(failures).toEqual([])
    } finally {await act(async () => tree.unmount())}
  })

  test(`Home ${kind} stop keeps feedback after a request accepted without confirmation`, async () => {
    homeWithStopCard(kind)
    const firstReply = delayed<ActionResult>()
    stopAnswer = () => firstReply.promise
    const tree = await render(React.createElement(Home))
    try {
      await press(tree, `stop-${realtime.slug}`)
      expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled).toBe(true)
      await act(async () => {firstReply.resolve({ok: true}); await firstReply.promise})
      expect(shown(tree)).toContain("正在停下…")
      expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled).toBe(true)
      await press(tree, `stop-${realtime.slug}`)
      expect(stopRequests).toEqual([{kind, slug: realtime.slug, confirmed: false}])
      expect(failures).toEqual([])
    } finally {await act(async () => tree.unmount())}
  })

  test(`Home ${kind} stop restores the control and shows the existing network error`, async () => {
    homeWithStopCard(kind)
    stopAnswer = async () => {throw new ApiError("网络断开", "offline")}
    const tree = await render(React.createElement(Home))
    try {
      await press(tree, `stop-${realtime.slug}`)
      expect(shown(tree)).not.toContain("正在停下…")
      expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled ?? false).toBe(false)
      expect(failures).toEqual(["连不上网，稍后再试"])
    } finally {await act(async () => tree.unmount())}
  })

  for (const changed of ["account", "backend"] as const) {
    test(`Home ${kind} stop does not send a confirmed request after the ${changed} changes`, async () => {
      homeWithStopCard(kind)
      const confirmation = delayed<boolean>()
      confirmAnswer = () => confirmation.promise
      stopAnswer = async () => stopConfirmation
      const tree = await render(React.createElement(Home))
      try {
        await press(tree, `stop-${realtime.slug}`)
        if (changed === "account") displayScope = "another-account"
        else displayEpoch++
        await act(async () => {confirmation.resolve(true); await confirmation.promise})
        expect(stopRequests).toEqual([{kind, slug: realtime.slug, confirmed: false}])
        expect(shown(tree)).not.toContain("正在停下…")
        expect(controls(tree, [`stop-${realtime.slug}`])[0].props.disabled ?? false).toBe(false)
        expect(failures).toHaveLength(1)
      } finally {await act(async () => tree.unmount())}
    })
  }
}

test("Reader Timeline displays newest date groups and rows first while keeping summary and cites", async () => {
  readerView = {schema_version: "v1alpha", output_id: "timeline-dates", experience: {slug: "social-assistance", name: "社交辅助"}, cited: {},
    output: {schema_version: "v1alpha", format: "timeline", title: "跨天记录", body: {items: [
      {at: new Date(2026, 9, 12, 10, 0).getTime(), title: "昨日第一条", cites: ["entry-yesterday"]},
      {at: new Date(2026, 9, 13, 9, 0).getTime(), title: "今日第一条", cites: ["entry-today"]},
      {at: new Date(2026, 9, 13, 11, 0).getTime(), title: "今日第二条"},
    ]}}}
  const tree = await render(React.createElement(Reader, {route: {name: "reader", outputId: "timeline-dates"}}))
  try {
    const headers = tree.root.findAllByType("Text").filter(node => node.props.testID?.startsWith("timeline-day-"))
    expect(headers.map(node => node.props.accessibilityRole)).toEqual(["header", "header"])
    expect(headers.map(node => textOf(node.props.children))).toEqual(["2026年10月13日", "2026年10月12日"])
    expect(headers.map(node => node.props.testID)).toEqual(["timeline-day-2", "timeline-day-0"])
    const texts = tree.root.findAllByType("Text").map(node => textOf(node.props.children))
    expect(texts.some(text => text.includes("2026年10月12日 10:00–2026年10月13日 11:00"))).toBe(true)
    expect(texts.some(text => text.includes("3 条"))).toBe(true)
    const body = shown(tree)
    expect(body.indexOf("今日第二条")).toBeLessThan(body.indexOf("今日第一条"))
    expect(body.indexOf("今日第一条")).toBeLessThan(body.indexOf("昨日第一条"))
    expect(controls(tree, ["cite-t0", "cite-t1"]).map(node => node.props.testID)).toEqual(["cite-t1", "cite-t0"])
    expect(readerView.output.format === "timeline" && readerView.output.body.items.map(item => item.title)).toEqual(["昨日第一条", "今日第一条", "今日第二条"])
  } finally {await act(async () => tree.unmount())}
})
