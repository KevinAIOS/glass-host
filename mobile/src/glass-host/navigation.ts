export const tabRoots = {
  glasses: "home",
  gallery: "gallery",
  apps: "apps",
  settings: "settings",
  workbench: "workbench",
} as const
export type HostTab = keyof typeof tabRoots
export type HostRoute =
  | "workbench"
  | "conversation"
  | "sessions"
  | "running"
  | "experiences"
  | "runtime-permissions"
  | "connector"
  | "home"
  | "gallery"
  | "apps"
  | "settings"
  | "devices"
  | "prepare"
  | "scan"
  | "paired"
  | "device"
  | "camera"
  | "video"
  | "audio"
  | "firmware"
  | "network"
  | "stream"
  | "display"
  | "advanced"
  | "developer"
  | "diagnostics"
  | "help"
  | "privacy"
  | "services"
  | "store"
  | "install"
  | "local-app"
  | "native-app"
  | "simulator"
export type NavigationState = {tab: HostTab; stacks: Record<HostTab, HostRoute[]>}
export const initialNavigation = (): NavigationState => ({
  tab: "glasses",
  stacks: {glasses: ["home"], gallery: ["gallery"], apps: ["apps"], settings: ["settings"], workbench: ["workbench"]},
})
export const currentRoute = (state: NavigationState): HostRoute => state.stacks[state.tab].at(-1)!
export type NavigationAction =
  | {type: "tab"; tab: HostTab}
  | {type: "push"; route: HostRoute}
  | {type: "back"}
  | {type: "install"}
  | {type: "paired"}
// UI navigation only. It never starts/stops the device, runtime, media, or an app.
export function navigate(state: NavigationState, action: NavigationAction): NavigationState {
  if (action.type === "tab") return {...state, tab: action.tab}
  if (action.type === "install") return {...state, tab: "apps", stacks: {...state.stacks, apps: ["apps", "install"]}}
  if (action.type === "paired")
    return {...state, tab: "glasses", stacks: {...state.stacks, glasses: ["home", "paired"]}}
  const stack = state.stacks[state.tab]
  if (action.type === "push") {
    if (currentRoute(state) === action.route) return state
    return {...state, stacks: {...state.stacks, [state.tab]: [...stack, action.route]}}
  }
  if (stack.length > 1) return {...state, stacks: {...state.stacks, [state.tab]: stack.slice(0, -1)}}
  if (state.tab !== "glasses") return {...state, tab: "glasses"}
  return state
}
