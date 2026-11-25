/**
 * AIOS Hub navigation: four tabs, each with its own page stack. Selecting a
 * tab opens its root page. UI only — it never starts or stops a device or app.
 */
import type {DeviceSettingsSection} from "../data/settings"

export type HubTab = "experiences" | "apps" | "assets" | "market"
export const hubTabs: {id: HubTab; label: string}[] = [
  {id: "experiences", label: "Experiences"},
  {id: "apps", label: "Apps"},
  {id: "assets", label: "Assets"},
  {id: "market", label: "Market"},
]

export type HubRoute =
  | {name: "home"}
  | {name: "my-experiences"}
  | {name: "experience"; slug: string}
  /** 可乐's Experience (after become_experience): its run page. */
  | {name: "assistant-experience"}
  | {name: "permissions"; slug: string}
  | {name: "permission"; slug: string; permission: string}
  | {name: "apps"}
  | {name: "app"; appId: string}
  | {name: "app-full"; appId: string}
  | {name: "assets"}
  | {name: "reader"; outputId: string; from?: string}
  | {name: "task"; taskId: string}
  | {name: "camera-roll"}
  | {name: "market"}
  | {name: "market-experience"; slug: string}
  | {name: "story"; storyId: string}
  | {name: "developer"; developerId: string; from?: string}
  | {name: "account"}
  | {name: "privacy"}
  | {name: "device"; deviceId?: string}
  | {name: "device-settings"; section: DeviceSettingsSection}
  | {name: "interrupt"}
  | {name: "assistant-voice"}
  | {name: "firmware"}
  | {name: "developer-tools"}
  | {name: "legacy"}
  | {name: "realtime-workbench"}
  | {name: "help"}
  | {name: "about"}
  | {name: "privacy-policy"}
  | {name: "gateway"}
  /** 安装测试版: Console's install link. `token` comes from a deep link or a scan; without it the page asks for one. */
  | {name: "install-link"; token?: string}

export type RouteName = HubRoute["name"]
/** Pages that keep the tab bar (from the design: tab roots, 我的 Experience, 相机胶卷, 开发者主页). */
const withTabBar = new Set<RouteName>(["home", "my-experiences", "apps", "assets", "camera-roll", "market", "developer"])
export const showsTabBar = (route: HubRoute) => withTabBar.has(route.name)
/** Pages drawn under the status bar (专题 hero, App 全屏). */
const fullBleed = new Set<RouteName>(["story", "app-full"])
export const isFullBleed = (route: HubRoute) => fullBleed.has(route.name)

export const tabRoot: Record<HubTab, HubRoute> = {
  experiences: {name: "home"},
  apps: {name: "apps"},
  assets: {name: "assets"},
  market: {name: "market"},
}
export type HubNavState = {tab: HubTab; stacks: Record<HubTab, HubRoute[]>}
export const initialHubNav = (): HubNavState => ({
  tab: "experiences",
  stacks: {experiences: [tabRoot.experiences], apps: [tabRoot.apps], assets: [tabRoot.assets], market: [tabRoot.market]},
})
export type HubNavAction =
  | {type: "tab"; tab: HubTab}
  | {type: "push"; route: HubRoute}
  | {type: "back"}
  /** Replace the top page (e.g. 安装 → 已安装 keeps one page). */
  | {type: "replace"; route: HubRoute}
  /** Pop back to the tab root, optionally switching tab first. */
  | {type: "root"; tab?: HubTab}

const same = (a: HubRoute, b: HubRoute) => JSON.stringify(a) === JSON.stringify(b)
export const currentHubRoute = (state: HubNavState) => state.stacks[state.tab].at(-1)!

export function hubNavigate(state: HubNavState, action: HubNavAction): HubNavState {
  const stack = state.stacks[state.tab]
  const set = (tab: HubTab, next: HubRoute[]) => ({...state, tab, stacks: {...state.stacks, [tab]: next}})
  switch (action.type) {
    case "tab":
      return set(action.tab, [tabRoot[action.tab]])
    case "push":
      return same(stack.at(-1)!, action.route) ? state : set(state.tab, [...stack, action.route])
    case "replace":
      return set(state.tab, [...stack.slice(0, -1), action.route])
    case "back":
      return stack.length > 1 ? set(state.tab, stack.slice(0, -1)) : state
    case "root": {
      const tab = action.tab ?? state.tab
      return set(tab, [tabRoot[tab]])
    }
  }
}
export const routeKey = (route: HubRoute, index: number) => `${index}:${JSON.stringify(route)}`
