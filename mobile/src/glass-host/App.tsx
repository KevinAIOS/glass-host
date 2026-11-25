import React, {useEffect, useRef} from "react"
import {useFonts} from "expo-font"
import {KeyboardProvider} from "react-native-keyboard-controller"
import {SafeAreaProvider} from "react-native-safe-area-context"
import {AppState, View} from "react-native"
import {isAiosPaused} from "./aios-run-state"
import {ControllerDeviceGateway, FakeDeviceGateway, setDeviceGateway} from "./data/device"
import {allowDeviceAccess} from "./platform"
import {hubSource, subscribeHubSource} from "./data/source"
import {HubApp} from "./screens/HubApp"
import {controller, useHostServices} from "./screens/LegacyHost"
import {requireMetaNative} from "./meta-native"
import {ServicesContext} from "./screens/settings/DeveloperTools"

/** Real glasses follow the real backend; fake data comes with fake glasses. */
function useDeviceGateway(battery: number | null, charging: boolean | null) {
  const latest = useRef({battery, charging})
  const activeGateway = useRef<ControllerDeviceGateway | undefined>(undefined)
  latest.current = {battery, charging}
  useEffect(() => {
    // The controller snapshot need not change when only the charge level does.
    activeGateway.current?.batteryChanged()
  }, [battery, charging])
  useEffect(() => {
    let kind: string | undefined
    let realGateway: ControllerDeviceGateway | undefined
    const pick = () => {
      if (hubSource().config.kind === kind) return
      kind = hubSource().config.kind
      realGateway = kind === "http" ? new ControllerDeviceGateway(controller, "aios.device.meta-rayban", () => latest.current.battery, allowDeviceAccess, async (id) => {
        const state = await requireMetaNative().snapshot()
        const device = state.devices.find((item) => `meta-${item.id}` === id)
        return {battery: device?.battery, charging: device?.charging}
      }, () => latest.current.charging) : undefined
      activeGateway.current = realGateway
      setDeviceGateway(
        // The existing pairing sheet selects Meta or X3; reference/simulator stay in the legacy developer UI.
        realGateway ?? new FakeDeviceGateway(),
      )
    }
    pick()
    const sourceSub = subscribeHubSource(pick)
    const appSub = AppState.addEventListener("change", (state) => {
      if (state === "active" && !isAiosPaused()) realGateway?.resumeAfterAuthorization()
    })
    return () => { sourceSub(); appSub.remove() }
  }, [])
}

/** Archivo (numbers and Latin). Chinese stays on the system fonts. */
function useHubFonts() {
  useFonts({
    "Archivo-Regular": require("../../assets/fonts/Archivo-Regular.ttf"),
    "Archivo-Medium": require("../../assets/fonts/Archivo-Medium.ttf"),
    "Archivo-SemiBold": require("../../assets/fonts/Archivo-SemiBold.ttf"),
  })
}

function Root() {
  useHubFonts()
  const services = useHostServices()
  useDeviceGateway(services.battery, services.charging)
  return (
    <ServicesContext.Provider value={services}>
      <View style={{flex: 1}}>
        <HubApp />
      </View>
    </ServicesContext.Provider>
  )
}

export default function App() {
  return (
    <SafeAreaProvider>
      {/* Edge-to-edge Android (targetSdk 35) ignores adjustResize; keyboard-controller measures the keyboard itself. */}
      <KeyboardProvider>
        <Root />
      </KeyboardProvider>
    </SafeAreaProvider>
  )
}
