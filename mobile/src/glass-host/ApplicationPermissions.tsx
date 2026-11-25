import React, {useEffect, useState} from "react"
import {Alert, Pressable, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {
  APP_PERMISSIONS,
  declaredPermissions,
  type AppPermission,
  type PermissionManifest,
} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {appPermissions, currentPermissionManifest} from "./app-permissions-native"
import {setAppPermission} from "./miniapps"
import {dark, light} from "./theme"

const LABELS: Record<AppPermission, [string, string]> = {
  MICROPHONE: ["麦克风", "Microphone"],
  CAMERA: ["摄像头", "Camera"],
  LOCATION: ["位置", "Location"],
  BACKGROUND_LOCATION: ["后台位置", "Background location"],
  READ_NOTIFICATIONS: ["读取通知", "Read notifications"],
  POST_NOTIFICATIONS: ["发送通知", "Post notifications"],
  CALENDAR: ["日历", "Calendar"],
}

export function ApplicationPermissions({
  packageName,
  version,
  onStopped,
}: {
  packageName: string
  version: string
  onStopped(): void
}) {
  const zh = getLocales()[0]?.languageCode === "zh"
  const palette = useColorScheme() === "dark" ? dark : light
  const [manifest, setManifest] = useState<PermissionManifest | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setManifest(null)
    setMessage("")
    currentPermissionManifest(packageName)
      .then((value) => {
        if (active) setManifest(value)
      })
      .catch(() => {
        if (active)
          setMessage(zh ? "无法读取权限清单，请重新打开应用列表。" : "Cannot read permissions. Reopen the app list.")
      })
    return () => {
      active = false
    }
  }, [packageName, version, zh])
  const permissions = APP_PERMISSIONS.filter((permission) =>
    declaredPermissions(manifest ?? undefined).includes(permission),
  )
  const granted = appPermissions.granted(packageName, manifest ?? undefined)
  async function change(permission: AppPermission, allow: boolean) {
    if (busy || !manifest?.version) return
    setBusy(true)
    setMessage("")
    try {
      await setAppPermission(packageName, manifest.version, permission, allow)
      onStopped()
      setMessage(zh ? "权限已保存，应用已停止。可重新启动。" : "Saved. App stopped; you can start it again.")
    } catch {
      setMessage(zh ? "权限修改未完成，请重新打开列表后重试。" : "Permission change failed. Reopen the list and retry.")
    } finally {
      setBusy(false)
      refresh((value) => value + 1)
    }
  }
  if (manifest && !permissions.length) return null
  return (
    <View style={{gap: 8, paddingVertical: 8}}>
      {!!permissions.length && (
        <Text style={{color: palette.ink, fontSize: 16, fontWeight: "600"}}>{zh ? "应用权限" : "App permissions"}</Text>
      )}
      {!!permissions.length && (
        <Text style={{color: palette.muted, fontSize: 15, lineHeight: 23}}>
          {zh
            ? "仅对此应用的当前版本生效。修改后应用会停止；设备系统权限仍需单独允许。"
            : "Applies to this app version. Changes stop the app. Device permissions are required separately."}
        </Text>
      )}
      {permissions.map((permission) => {
        const allowed = granted.includes(permission)
        const label = LABELS[permission][zh ? 0 : 1]
        return (
          <Pressable
            key={permission}
            testID={`app-permission-${packageName}-${permission}`}
            accessibilityRole="switch"
            accessibilityLabel={label}
            accessibilityState={{checked: allowed, disabled: busy}}
            disabled={busy}
            onPress={() => {
              if (allowed) {
                void change(permission, false)
                return
              }
              Alert.alert(
                zh ? `允许使用${label}？` : `Allow ${label}?`,
                zh
                  ? "允许此版本使用该能力。你可以随时在这里撤销。"
                  : "Allow this version to use this capability. You can revoke it here at any time.",
                [
                  {text: zh ? "取消" : "Cancel", style: "cancel"},
                  {
                    text: zh ? "允许" : "Allow",
                    onPress: () => {
                      void change(permission, true)
                    },
                  },
                ],
              )
            }}
            style={{minHeight: 48, justifyContent: "center", opacity: busy ? 0.5 : 1}}>
            <Text style={{color: palette.ink, fontSize: 16, lineHeight: 25}}>
              {label} ·{" "}
              {allowed
                ? zh
                  ? "已允许 · 点按撤销"
                  : "Allowed · tap to revoke"
                : zh
                ? "未允许 · 点按授权"
                : "Denied · tap to allow"}
            </Text>
          </Pressable>
        )
      })}
      {!!message && (
        <Text
          testID={`app-permission-status-${packageName}`}
          accessibilityLiveRegion="polite"
          style={{color: palette.ink, fontSize: 15, lineHeight: 23}}>
          {message}
        </Text>
      )}
    </View>
  )
}
