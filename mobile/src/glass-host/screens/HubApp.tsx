import React, {useCallback, useEffect, useMemo, useReducer, useState} from "react"
import {BackHandler, Linking, StatusBar, View} from "react-native"
import {useSafeAreaInsets} from "react-native-safe-area-context"
import {createMMKV} from "react-native-mmkv"
import {OverlayProvider, useOverlay} from "../components/overlay"
import {useFlagStore} from "../data/dev-flags"
import {StackView} from "../components/StackView"
import {TabBar} from "../components/TabBar"
import {useDevices} from "../data/device"
import {hubSource, useHubSource} from "../data/source"
import {invalidate} from "../data/store"
import {installDeepLinkToken} from "../data/install-link"
import {hub} from "../theme"
import {NavProvider, useNav} from "./context"
import {renderRoute} from "./registry"
import {hubNavigate, hubTabs, initialHubNav, isFullBleed, routeKey, showsTabBar, type HubNavState, type HubRoute} from "./routes"
import {restoreSession, signOut as accountSignOut} from "../data/account"
import {Login} from "./settings/Login"
import {Splash} from "./Splash"
import {InboxPrompter} from "./asks/InboxPrompter"
import {AiosPauseNotice} from "../components/AiosPauseNotice"
import {RealtimeRunner} from "./experiences/RealtimeRunner"

function Frame({route}: {route: HubRoute}) {
  const insets = useSafeAreaInsets()
  const nav = useNav()
  return (
    <View style={{flex: 1, backgroundColor: hub.color.bg, paddingTop: isFullBleed(route) ? 0 : insets.top}}>
      {route.name === "home" && <AiosPauseNotice active={nav.state.tab === "experiences" && nav.state.stacks.experiences.at(-1)?.name === "home"} />}
      <View style={{flex: 1}}>{renderRoute(route)}</View>
      {showsTabBar(route) && (
        <TabBar
          active={nav.state.tab}
          onSelect={(tab) => (tab === nav.state.tab ? nav.root(tab) : nav.tab(tab))}
        />
      )}
    </View>
  )
}

function Tabs({state, dispatch}: {state: HubNavState; dispatch: (a: Parameters<typeof hubNavigate>[1]) => void}) {
  const back = useCallback(() => dispatch({type: "back"}), [dispatch])
  return (
    <View style={{flex: 1}}>
      {hubTabs.map(({id}) => (
        <View key={id} style={{flex: 1, display: id === state.tab ? "flex" : "none"}}>
          <TabStack routes={state.stacks[id]} onBack={back} />
        </View>
      ))}
    </View>
  )
}
function TabStack({routes, onBack}: {routes: HubRoute[]; onBack(): void}) {
  const pages = useMemo(() => routes.map((route, i) => ({key: routeKey(route, i), node: <Frame route={route} />})), [routes])
  return <StackView pages={pages} onBack={onBack} />
}

/**
 * App 内权限: a miniapp asking for the microphone, camera… gets the same
 * centered dialog Experience permissions use. The asker lives with the native
 * permission store, so it is reached lazily here.
 */
function AppPermissionPrompter() {
  const overlay = useOverlay()
  useEffect(() => {
    let asker: typeof import("../app-permissions-native")["appPermissionAsker"] | undefined
    try {
      asker = (require("../app-permissions-native") as typeof import("../app-permissions-native")).appPermissionAsker
    } catch {
      return
    }
    asker.setPrompter(async (ask) => {
      const v = await overlay.alert({
        title: ask.title,
        message: ask.message,
        actions: [
          {label: "不行", role: "cancel", value: "no"},
          {label: "可以", role: "primary", value: "yes"},
        ],
      })
      return v === "yes"
    })
    return () => asker?.setPrompter(undefined)
  }, [overlay])
  return null
}
const devFlags = createMMKV({id: "aios.glass.devflags"})
useFlagStore({
  get: (key) => devFlags.getBoolean(key),
  set: (key, value) => devFlags.set(key, value),
  remove: (key) => devFlags.remove(key),
})

/** Fake mode: the fake backend hears about the simulated glasses (等眼镜回来、已切到手机麦克风). */
function useFakeDeviceSync() {
  const {active, devices} = useDevices()
  const phase = active?.phase
  const camera = !!active?.capabilities.includes("camera")
  const source = useHubSource()
  useEffect(() => {
    const fake = hubSource().fake
    if (!fake) return
    fake.setDevice(
      !devices.length || !active
        ? {state: "none"}
        : {
            state: phase === "connected" ? "connected" : "nearby_unreachable",
            name: active.name,
            battery: active.battery ?? 0,
            remainingMinutes: active.remainingMinutes ?? 0,
            hasCamera: camera,
          },
    )
    invalidate()
  }, [phase, camera, devices.length, active, source])
}

/**
 * `aios://install/<code>` (Console's install link) opens 安装测试版 on its 确认
 * step. A link that arrives before sign-in waits until the tabs are up.
 */
function useInstallDeepLink(ready: boolean, dispatch: (a: Parameters<typeof hubNavigate>[1]) => void) {
  const [pending, setPending] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    const receive = (url: string | null) => {
      const token = installDeepLinkToken(url)
      if (active && token) setPending(token)
    }
    const sub = Linking.addEventListener("url", ({url}) => receive(url))
    void Linking.getInitialURL()
      .then(receive)
      .catch(() => {})
    return () => {
      active = false
      sub.remove()
    }
  }, [])
  useEffect(() => {
    if (!ready || !pending) return
    dispatch({type: "push", route: {name: "install-link", token: pending}})
    setPending(null)
  }, [ready, pending, dispatch])
}

/**
 * AIOS Hub: 开屏 → 登录 → four tabs (Experiences / Apps / Assets / Market).
 * Settings moved behind the avatar (账号).
 */
export function HubApp({initial = "splash", initialNav}: {initial?: "splash" | "login" | "home"; initialNav?: HubNavState}) {
  const [phase, setPhase] = useState(initial)
  const [state, dispatch] = useReducer(hubNavigate, undefined, () => initialNav ?? initialHubNav())
  useFakeDeviceSync()
  useInstallDeepLink(phase === "home", dispatch)
  const signOut = useCallback(() => {
    void accountSignOut()
    dispatch({type: "root", tab: "experiences"})
    setPhase("login")
  }, [])
  useEffect(() => {
    if (phase !== "splash") return
    // Someone who signed in before goes straight to 首页; the token was kept,
    // so the backend already knows whose glasses these are.
    const t = setTimeout(() => setPhase(restoreSession() ? "home" : "login"), 700)
    return () => clearTimeout(t)
  }, [phase])
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (phase !== "home" || state.stacks[state.tab].length < 2) return false
      dispatch({type: "back"})
      return true
    })
    return () => sub.remove()
  }, [phase, state])
  return (
    <View style={{flex: 1, backgroundColor: hub.color.bg}}>
      <StatusBar barStyle="dark-content" />
      <OverlayProvider>
        <AppPermissionPrompter />
        <NavProvider state={state} dispatch={dispatch} signOut={signOut}>
          {phase === "home" && <InboxPrompter />}
          {phase === "home" && <RealtimeRunner />}
          {phase === "splash" ? (
            <Splash />
          ) : phase === "login" ? (
            <Login onSignedIn={() => setPhase("home")} />
          ) : (
            <Tabs state={state} dispatch={dispatch} />
          )}
        </NavProvider>
      </OverlayProvider>
    </View>
  )
}
