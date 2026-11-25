import {Action, Body, Footnote, Group, Row} from "./ui"
import React, {useEffect, useState} from "react"
import {AppState, Pressable, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {createMMKV} from "react-native-mmkv"
import {File, Paths} from "expo-file-system"
import {FirmwareController} from "./firmware-controller"
import {requireMetaNative} from "./meta-native"
import {hostPlatform} from "./platform"
import type {FirmwareInspection} from "../../../aios/adapters/meta/firmware-policy"
import {dark, light} from "./theme"

const baselines = createMMKV({id: "aios.glass.firmware-baselines"})
const zh = getLocales()[0]?.languageCode === "zh"
const reasons = {
  sdk_compatible: ["SDK 报告兼容", "SDK reports compatible"],
  firmware_unknown: ["SDK 未提供固件版本", "SDK did not provide the firmware version"],
  device_update_required: ["SDK 要求更新眼镜；相机已停用", "SDK requires a glasses update; camera disabled"],
  sdk_update_required: ["需要更新 AIOS 的设备适配；相机已停用", "AIOS device adapter needs an update; camera disabled"],
  compatibility_unknown: ["兼容状态未知；相机已停用", "Compatibility unknown; camera disabled"],
  sdk_unvalidated: ["此 SDK 版本尚未验证；相机已停用", "This SDK version is unvalidated; camera disabled"],
}

export function MetaFirmwarePanel() {
  const palette = useColorScheme() === "dark" ? dark : light
  const [state, setState] = useState<FirmwareInspection | null>(null)
  const [error, setError] = useState(false)
  const [details, setDetails] = useState(false)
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
      // One bounded private diagnostic, containing no account credentials or media.
      try {
        new File(Paths.cache, "aios-firmware-state.json").write(JSON.stringify(result))
      } catch {}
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
    const native = requireMetaNative().addListener("change", () => {
      void refresh()
    })
    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") void refresh()
    })
    const device = hostPlatform.subscribe(() => {
      void refresh()
    })
    return () => {
      request.active = false
      controller.cancel()
      native.remove()
      app.remove()
      device()
    }
  }, [controller])
  return (
    <View style={{gap: 12, paddingBottom: 16}} testID="meta-firmware-panel">
      <Body>
        {zh
          ? "固件更新由 Meta AI 管理。AIOS 暂不提供安装或降级。"
          : "Meta AI manages firmware updates. AIOS does not provide installation or downgrades."}
      </Body>
      {error && (
        <Body error>
          {zh ? "无法读取当前设备，请检查连接后刷新。" : "Cannot read this device. Check the connection and refresh."}
        </Body>
      )}
      {state && (
        <>
          <Group>
            <Row id="firmware-device" title={state.name} />
            <Row
              id="firmware-compatibility"
              title={zh ? "兼容状态" : "Compatibility"}
              subtitle={reasons[state.assessment.reason][zh ? 0 : 1]}
            />
          </Group>
          {!state.available && (
            <Body>
              {zh
                ? "眼镜当前不可用，显示的是连接组件保留的版本信息。"
                : "Glasses unavailable. Showing the version retained by the device adapter."}
            </Body>
          )}
          {state.changed && (
            <Body error>
              {zh
                ? "固件版本已变化，需重新检查连接、拍照和音视频功能。"
                : "Firmware has changed. Check connection, camera and audio/video again."}
            </Body>
          )}
          <Group>
            <Row
              title={zh ? "版本详情" : "Version details"}
              value={details ? (zh ? "收起" : "Hide") : undefined}
              onPress={() => setDetails(!details)}
            />
          </Group>
          {details && (
            <>
              <Group>
                <Row
                  id="firmware-version"
                  title={zh ? "当前固件" : "Current firmware"}
                  subtitle={state.firmware || "—"}
                />
                <Row title="Meta DAT" value={state.sdkVersion} />
                {state.baseline && (
                  <Row
                    id="firmware-baseline"
                    title={zh ? "首次记录的版本" : "First recorded version"}
                    subtitle={`${state.baseline.firmware} · DAT ${state.baseline.sdkVersion}`}
                  />
                )}
              </Group>
              <Footnote>
                {zh
                  ? "SDK 兼容与首次记录不代表固件回归已通过。开发测试请保留可用基准版本。"
                  : "SDK compatibility and a recorded version do not establish firmware regression coverage. Keep a working baseline for development."}
              </Footnote>
            </>
          )}
        </>
      )}
      <Action
        id="firmware-refresh"
        label={zh ? "刷新固件状态" : "Refresh firmware status"}
        busy={busy}
        onPress={() => {
          void refresh()
        }}
      />
    </View>
  )
}
