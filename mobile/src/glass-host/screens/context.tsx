import React, {createContext, useContext, useMemo} from "react"
import {useOverlay, type Overlay} from "../components/overlay"
import {hubSource, type HubSource} from "../data/source"
import {runAction} from "../data/store"
import type {ActionResult} from "../data/types"
import type {HubNavAction, HubNavState, HubRoute, HubTab} from "./routes"

export type HubNav = {
  state: HubNavState
  push(route: HubRoute): void
  replace(route: HubRoute): void
  back(): void
  tab(tab: HubTab): void
  root(tab?: HubTab): void
  /** Opens 账号 from the avatar. */
  openAccount(): void
  /** Sign out: back to the login page. */
  signOut(): void
}
const NavContext = createContext<HubNav | null>(null)
export function NavProvider({
  state,
  dispatch,
  signOut,
  children,
}: React.PropsWithChildren<{state: HubNavState; dispatch(action: HubNavAction): void; signOut(): void}>) {
  const nav = useMemo<HubNav>(
    () => ({
      state,
      push: (route) => dispatch({type: "push", route}),
      replace: (route) => dispatch({type: "replace", route}),
      back: () => dispatch({type: "back"}),
      tab: (tab) => dispatch({type: "tab", tab}),
      root: (tab) => dispatch({type: "root", tab}),
      openAccount: () => dispatch({type: "push", route: {name: "account"}}),
      signOut,
    }),
    [state, dispatch, signOut],
  )
  return <NavContext.Provider value={nav}>{children}</NavContext.Provider>
}
export function useNav() {
  const nav = useContext(NavContext)
  if (!nav) throw new Error("useNav needs a NavProvider")
  return nav
}

/** Everything a screen needs: navigation, overlays, the data source and an action runner. */
export function useHub() {
  const nav = useNav()
  const overlay = useOverlay()
  return useMemo(
    () => ({
      nav,
      overlay,
      source: (): HubSource => hubSource(),
      /**
       * Runs an action; a backend `needs_confirm` becomes the centered alert
       * (tone: danger for 回不去的动作, strong for 停下/关掉, primary for 换).
       */
      act: (call: (confirmed: boolean) => Promise<ActionResult>, tone: "primary" | "danger" | "strong" = "strong") =>
        runAction(call, {
          confirm: (spec) => overlay.confirm(spec, tone),
          fail: (message) => void overlay.alert({title: message, actions: [{label: "好", role: "strong"}]}),
        }),
    }),
    [nav, overlay],
  )
}
export type Hub = ReturnType<typeof useHub>
export type {Overlay}
