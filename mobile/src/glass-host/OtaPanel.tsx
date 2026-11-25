import {Action} from "./ui"
import React, {useState, useSyncExternalStore} from "react"
import {Alert, Pressable, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {hostOta} from "./ota-host"
import {hostPermissions, hostPlatform} from "./platform"
import {MetaFirmwarePanel} from "./MetaFirmwarePanel"
import {dark, light} from "./theme"

const zh = getLocales()[0]?.languageCode === "zh"
const errors: Record<string, [string, string]> = {
  source_unconfigured: ["此构建尚未配置 AIOS 固件更新源。", "This build has no AIOS firmware update source."],
  baseline_protected: [
    "未配置已验证的旧固件备用机或恢复方案，已阻止升级唯一基准。",
    "No verified spare baseline or recovery procedure is configured. Upgrade blocked to preserve the baseline.",
  ],
  disconnected: ["请先连接眼镜，再检查更新。", "Connect your glasses before checking for updates."],
  unsupported: ["当前设备不支持此固件升级流程。", "This device does not support this firmware update flow."],
  permission_denied: ["需要允许固件更新和网络访问。", "Firmware update and network access are required."],
  device_changed: ["设备或版本已变化，请重新检查更新。", "The device or version changed. Check for updates again."],
  battery_low: [
    "请将眼镜充电至至少 25%，并确认电量已同步。",
    "Charge the glasses to at least 25% and wait for the battery reading.",
  ],
  pin_unavailable: [
    "更新清单不可用或校验失败，请联系固件发布方。",
    "The update manifest is unavailable or invalid. Contact your firmware publisher.",
  ],
  network: ["无法连接更新源，请检查网络后重试。", "Cannot reach the update source. Check your network and retry."],
  missing_build: ["尚未收到眼镜版本，请稍后重新检查。", "Waiting for the glasses version. Try checking again shortly."],
  dev_build: ["此构建尚未配置 AIOS 固件更新源。", "This build has no AIOS firmware update source."],
}
const message = (error: string) =>
  (errors[error] ?? [
    "操作未完成，请检查连接和设备状态后重试。",
    "Operation failed. Check the connection and device state, then retry.",
  ])[zh ? 0 : 1]
const phases = {
  starting: ["正在准备更新", "Preparing update"],
  updating: ["正在更新", "Updating"],
  disconnected: ["等待眼镜重新连接", "Waiting for glasses to reconnect"],
  restarting: ["眼镜正在重启", "Glasses are restarting"],
  complete: ["设备报告更新完成", "Device reports update complete"],
  failed: ["更新未完成", "Update did not complete"],
}
const hotspotPhases = {
  idle: ["", ""],
  downloading: ["下载并校验更新文件", "Downloading and verifying files"],
  starting_hotspot: ["开启眼镜热点", "Starting glasses hotspot"],
  joining_hotspot: ["连接眼镜热点", "Joining glasses hotspot"],
  serving: ["向眼镜提供更新文件", "Serving update files to glasses"],
}

export function OtaPanel() {
  const device = useSyncExternalStore(hostPlatform.subscribe, hostPlatform.getSnapshot).device
  return device?.profile === "aios.device.meta-rayban" ? <MetaFirmwarePanel key={device.id} /> : <ManagedOtaPanel />
}

function ManagedOtaPanel() {
  const state = useSyncExternalStore(hostOta.subscribe, hostOta.getSnapshot)
  const palette = useColorScheme() === "dark" ? dark : light
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const text = {color: palette.ink, fontSize: 16, lineHeight: 25} as const
  const invoke = async (action: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch {
      setError(message("operation_failed"))
    } finally {
      setBusy(false)
    }
  }
  const button = (id: string, label: string, action: () => void, disabled = false) => (
    <Action
      id={id}
      label={label}
      onPress={action}
      disabled={disabled || busy}
      secondary={id.includes("cancel") || id.includes("close")}
    />
  )
  const check = () => {
    const run = () =>
      void invoke(async () => {
        if (!(await hostPermissions.grant(["aios.permission.update", "aios.permission.network"]))) {
          setError(message("permission_denied"))
          return
        }
        await hostOta.check()
      })
    const granted = ["aios.permission.update", "aios.permission.network"].every((id) =>
      hostPermissions.snapshot().some((p) => p.id === id && p.state === "granted"),
    )
    if (granted) run()
    else
      Alert.alert(
        zh ? "允许检查固件更新？" : "Allow firmware updates?",
        zh
          ? "AIOS 将访问固件更新源。安装前会展示版本并再次由你确认。"
          : "AIOS will access the firmware source. You will review and confirm the version before installation.",
        [
          {text: zh ? "取消" : "Cancel", style: "cancel"},
          {text: zh ? "允许" : "Allow", onPress: run},
        ],
      )
  }
  const install = state.install
  const percent =
    install?.hotspotPhase === "downloading"
      ? install.hotspotArtifactPercent
      : install?.otaStatus?.overallPercent ?? install?.otaProgress?.progress
  return (
    <View style={{gap: 10, marginTop: 8, paddingBottom: 16}}>
      <Text style={{...text, color: palette.muted}}>
        {zh
          ? "检查与你的眼镜匹配的固件。安装期间请保持眼镜有电、手机在附近。"
          : "Check firmware for your glasses. Keep them charged and your phone nearby during installation."}
      </Text>
      {(error || state.error) && (
        <Text testID="ota-error" accessibilityRole="alert" style={{...text, color: palette.error}}>
          {error || message(state.error)}
        </Text>
      )}
      {state.phase !== "installing" &&
        button(
          "ota-check",
          state.phase === "checking"
            ? zh
              ? "正在检查…"
              : "Checking…"
            : zh
            ? "检查固件更新"
            : "Check firmware updates",
          check,
          state.phase === "checking",
        )}
      {state.phase === "current" && (
        <Text style={text}>
          {zh ? "已与更新源核对，当前无需更新。" : "Checked against the update source. No update is needed."}
        </Text>
      )}
      {state.version && (
        <Text style={{...text, fontWeight: "600"}}>
          {zh ? "目标版本" : "Target version"} · {state.version}
        </Text>
      )}
      {!!state.notes && <Text style={text}>{state.notes}</Text>}
      {state.phase === "available" &&
        button("ota-install", zh ? "安装此版本" : "Install this version", () => {
          Alert.alert(
            zh ? "安装固件更新？" : "Install firmware update?",
            `${state.version}\n${
              zh
                ? "眼镜可能会重启。开始安装后请勿关闭眼镜或中断连接。"
                : "The glasses may restart. Do not power them off or interrupt the connection once installation begins."
            }`,
            [
              {text: zh ? "取消" : "Cancel", style: "cancel"},
              {text: zh ? "安装" : "Install", onPress: () => hostOta.start()},
            ],
          )
        })}
      {state.phase === "installing" && install && (
        <>
          <Text accessibilityLiveRegion="polite" style={{...text, fontWeight: "600"}}>
            {phases[install.displayState][zh ? 0 : 1]}
          </Text>
          {install.hotspotPhase !== "idle" && (
            <Text style={text}>{hotspotPhases[install.hotspotPhase][zh ? 0 : 1]}</Text>
          )}
          {percent != null && <Text style={text}>{Math.max(0, Math.min(100, Math.round(percent)))}%</Text>}
          {install.displayState === "failed" && (
            <Text style={{...text, color: palette.error}}>
              {zh ? "请检查眼镜连接和网络后重试。" : "Check the glasses connection and network, then retry."}
            </Text>
          )}
          {install.canCancelPreparation &&
            button(
              "ota-cancel",
              zh ? "取消准备更新" : "Cancel preparation",
              () => void invoke(() => hostOta.cancelPreparation()),
            )}
          {install.displayState === "failed" &&
            button("ota-retry", zh ? "重试更新" : "Retry update", () => hostOta.retry())}
          {["complete", "failed"].includes(install.displayState) &&
            button(
              "ota-finish",
              zh ? "返回更新检查" : "Return to update check",
              () => void invoke(() => hostOta.finish()),
              install.continueButtonDisabled,
            )}
        </>
      )}
    </View>
  )
}
