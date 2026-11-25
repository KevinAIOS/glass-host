import React, {useEffect, useState, useSyncExternalStore} from "react"
import {AppState, Text, View} from "react-native"
import {createMMKV} from "react-native-mmkv"
import {Card, EmptyState, FadeIn, NavBack, Note, Page, Pill} from "../../components/primitives"
import {useDevices} from "../../data/device"
import {firmwareMode, metaFirmwareView} from "../../data/firmware"
import {FirmwareController} from "../../firmware-controller"
import {requireMetaNative} from "../../meta-native"
import {OtaPanel} from "../../OtaPanel"
import {hostPlatform} from "../../platform"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import type {FirmwareInspection} from "../../../../../aios/adapters/meta/firmware-policy"

const c = hub.color
/** Same store the legacy MetaFirmwarePanel keeps its first-observed versions in. */
const baselines = createMMKV({id: "aios.glass.firmware-baselines"})

/**
 * P2Firmware · 固件更新, on the real adapter state.
 * Meta glasses: display-only — the version the adapter reports plus the Meta AI hint.
 * Other glasses: the legacy OTA flow (check / download / install) as it is.
 */
export function Firmware({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const {active} = useDevices()
  const platform = useSyncExternalStore(hostPlatform.subscribe, hostPlatform.getSnapshot)
  const profile = platform.device?.profile ?? active?.profile
  const mode = firmwareMode(profile, !!platform.device || !!active)
  return (
    <View style={{flex: 1}}>
      <NavBack label={active?.name ?? platform.device?.name ?? "眼镜"} onPress={h.nav.back} />
      <Page>
        <Text accessibilityRole="header" style={{paddingTop: 8, paddingBottom: 20, fontSize: 28, fontWeight: "600", letterSpacing: -0.84, lineHeight: 32, color: c.ink}}>
          固件更新
        </Text>
        {mode === "none" && <EmptyState title="还没连眼镜" body="连上眼镜之后，这里显示它的固件版本。" />}
        {mode === "meta" && <MetaFirmware />}
        {mode === "managed" && (
          <>
            <Card radius={hub.radius.tile} style={{paddingHorizontal: 16}}>
              <OtaPanel />
            </Card>
            <Note style={{marginTop: 16, paddingHorizontal: 4}}>更新的时候把眼镜放在盒子里充着电，这期间眼镜用不了。</Note>
          </>
        )}
      </Page>
    </View>
  )
}

/** Reads the Meta adapter through the same FirmwareController the legacy panel uses. */
function MetaFirmware() {
  const [state, setState] = useState<FirmwareInspection | null>(null)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [controller] = useState(
    () =>
      new FirmwareController({
        selected: () => {
          const d = hostPlatform.getSnapshot().device
          return d?.profile === "aios.device.meta-rayban" ? d.id.replace(/^meta-/, "") : null
        },
        snapshot: () => requireMetaNative().snapshot(),
        load: (id) => baselines.getString(id) ?? null,
        save: (id, value) => {
          if (!baselines.contains(id) && baselines.getAllKeys().length >= 16) throw new Error("baseline_storage_full")
          baselines.set(id, value)
        },
      }),
  )
  const [request] = useState(() => ({active: true, revision: 0}))
  const refresh = async () => {
    const revision = ++request.revision
    setBusy(true)
    setError(false)
    try {
      const result = await controller.refresh()
      if (!request.active || revision !== request.revision || !result) return
      setState(result)
    } catch {
      if (request.active && revision === request.revision) {
        setState(null)
        setError(true)
      }
    } finally {
      if (request.active && revision === request.revision) setBusy(false)
    }
  }
  useEffect(() => {
    request.active = true
    void refresh()
    let native: {remove(): void} | null = null
    try {
      native = requireMetaNative().addListener("change", () => void refresh())
    } catch {
      // No Meta adapter in this build: the first refresh already reported it.
    }
    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") void refresh()
    })
    const device = hostPlatform.subscribe(() => void refresh())
    return () => {
      request.active = false
      controller.cancel()
      native?.remove()
      app.remove()
      device()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller])
  const view = state ? metaFirmwareView(state) : null
  return (
    <FadeIn deps={[view?.version, error]}>
      <Card radius={hub.radius.tile} style={{paddingTop: 16, paddingHorizontal: 16, paddingBottom: 18}}>
        {view ? (
          <>
            <Text testID="firmware-version" style={[hubType.row, numeric, {fontWeight: "600", color: c.ink}]}>
              {view.version}
            </Text>
            <Text testID="firmware-compatibility" style={[hubType.meta, numeric, {marginTop: 4, color: view.warn ? c.red : c.weak}]}>
              {view.compatibility} · 适配 {view.sdk}
            </Text>
            {view.notes.map((n) => (
              <Text key={n} style={{marginTop: 8, fontSize: 14, lineHeight: 22, color: c.ink}}>
                {n}
              </Text>
            ))}
          </>
        ) : (
          <Text style={[hubType.row, {fontWeight: "600", color: error ? c.red : c.ink}]}>{error ? "读不到眼镜的版本" : "正在读取"}</Text>
        )}
        <Text style={{marginTop: 12, fontSize: 14, lineHeight: 22, color: c.sec}}>{view?.hint ?? "这副眼镜的固件由 Meta AI 更新，AIOS 不提供安装或降级。"}</Text>
        <View style={{marginTop: 16}}>
          <Pill label="重新读取" variant="fill" size="md" testID="firmware-refresh" busy={busy} onPress={() => void refresh()} />
        </View>
      </Card>
    </FadeIn>
  )
}
