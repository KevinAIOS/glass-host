import {Action, Group, Row} from "./ui"
import {Grid2X2} from "lucide-react-native"
import {ApplicationPermissions} from "./ApplicationPermissions"
import React, {useEffect, useRef, useState} from "react"
import type {ManagedPackage} from "./package-manager"
import {Alert, Pressable, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {useApps} from "../../modules/engine/src/stores/apps"
import {
  installLocalFixture,
  launchLocalApp,
  stopLocalApp,
  uninstallLocalApp,
  fixtureStorageState,
  FIXTURE_PACKAGE,
} from "./miniapps"
import {dark, light} from "./theme"
import {openLocalApp} from "./miniapps"
import {MiniappView, type OpenMiniapp} from "./MiniappView"
import {PackageImport, packageError} from "./PackageImport"
import {packageManager} from "./package-native"

export function MiniappPanel({
  sideload,
  consumed,
  view = "manage",
  selected,
  onSelect,
}: {
  sideload?: string | null
  consumed?(): void
  view?: "list" | "manage" | "install" | "developer"
  selected?: string
  onSelect?(packageName: string): void
}) {
  const zh = getLocales()[0]?.languageCode === "zh"
  const palette = useColorScheme() === "dark" ? dark : light
  const apps = useApps()
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const [message, setMessage] = useState("")
  const [open, setOpen] = useState<OpenMiniapp | null>(null)
  // An incoming update must expose its confirmation instead of leaving it behind the old app's modal.
  useEffect(() => {
    if (sideload) setOpen(null)
  }, [sideload])
  const [, changed] = useState(0)
  useEffect(() => packageManager.subscribe(() => changed((v) => v + 1)), [])
  let managed: ManagedPackage[] = []
  let registryError = ""
  try {
    managed = packageManager.list()
  } catch (error) {
    registryError = packageError(error, zh)
  }
  // A damaged/missing bundle must remain manageable even when the runtime cannot project its tile.
  const displayedApps = [
    ...apps,
    ...managed
      .filter((p) => !apps.some((a) => a.packageName === p.packageName))
      .map((p) => ({packageName: p.packageName, name: p.name, version: p.active, running: false})),
  ]
  const action = async (work: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setMessage("")
    try {
      await work()
    } catch (error) {
      setMessage(packageError(error, zh))
    } finally {
      setBusy(false)
      working.current = false
      changed((v) => v + 1)
    }
  }
  const button = (id: string, label: string, onPress: () => void, disabled = false) => (
    <Action
      id={id}
      label={label}
      onPress={onPress}
      secondary={!id.startsWith("miniapp-open-")}
      destructive={id.startsWith("miniapp-uninstall")}
      disabled={busy || disabled || !!registryError}
    />
  )
  return (
    <View style={{gap: 12}}>
      {open && <MiniappView app={open} close={() => setOpen(null)} />}
      {(view === "install" || view === "developer") && (
        <PackageImport changed={() => changed((v) => v + 1)} sideload={sideload} consumed={consumed} />
      )}
      {!!registryError && (
        <Text accessibilityRole="alert" style={{color: palette.error}}>
          {registryError}
        </Text>
      )}
      {view !== "install" && displayedApps.length === 0 && !registryError && (
        <Text style={{color: palette.muted}}>{zh ? "尚未安装本地应用" : "No local apps installed"}</Text>
      )}
      {view === "developer" &&
        !apps.some((app) => app.packageName === FIXTURE_PACKAGE) &&
        button("miniapp-install-fixture", zh ? "安装本地测试应用" : "Install local test app", () => {
          void action(installLocalFixture)
        })}
      {view === "manage" && selected && !displayedApps.some((app) => app.packageName === selected) && (
        <Text style={{color: palette.muted, fontSize: 16, lineHeight: 24}}>
          {zh ? "此应用已不在本机，请返回应用列表。" : "This app is no longer installed. Return to the app list."}
        </Text>
      )}
      {view === "list" && (
        <Group>
          {displayedApps.map((app) => (
            <Row
              key={app.packageName}
              id={`app-detail-${app.packageName}`}
              title={app.name}
              value={
                managed.some((p) => p.packageName === app.packageName && !p.enabled)
                  ? zh
                    ? "已禁用"
                    : "Disabled"
                  : app.running
                  ? zh
                    ? "运行中"
                    : "Running"
                  : undefined
              }
              icon={<Grid2X2 size={18} color={palette.primary} />}
              onPress={() => onSelect?.(app.packageName)}
            />
          ))}
        </Group>
      )}
      {(view === "manage" || view === "developer") &&
        displayedApps
          .filter((app) => !selected || app.packageName === selected)
          .map((app) => (
            <View key={app.packageName} style={{backgroundColor: palette.panel, borderRadius: 16, padding: 18, gap: 8}}>
              <Text style={{color: palette.ink, fontSize: 17}}>{app.name}</Text>
              <Text
                testID={`package-version-${app.packageName}`}
                style={{color: palette.muted, fontSize: 16, lineHeight: 25}}>
                {zh ? "当前版本：" : "Current version: "}
                {app.version}
              </Text>
              {button(
                `miniapp-open-${app.packageName}`,
                zh ? "打开应用界面" : "Open app view",
                () => {
                  void action(async () => setOpen(await openLocalApp(app.packageName)))
                },
                managed.some((p) => p.packageName === app.packageName && !p.enabled),
              )}
              <Text testID="miniapp-running-state" style={{color: palette.muted}}>
                {managed.some((p) => p.packageName === app.packageName && !p.enabled)
                  ? zh
                    ? "已禁用"
                    : "Disabled"
                  : app.running
                  ? zh
                    ? "运行中"
                    : "Running"
                  : zh
                  ? "已停止"
                  : "Stopped"}
              </Text>
              {button(
                `miniapp-${app.running ? "stop" : "start"}-${app.packageName}`,
                app.running ? (zh ? "停止" : "Stop") : zh ? "启动" : "Start",
                () => {
                  void action(() => (app.running ? stopLocalApp(app.packageName) : launchLocalApp(app.packageName)))
                },
                managed.some((p) => p.packageName === app.packageName && !p.enabled),
              )}
              <ApplicationPermissions
                packageName={app.packageName}
                version={app.version ?? ""}
                onStopped={() => {
                  setOpen(null)
                  changed((v) => v + 1)
                }}
              />
              {managed
                .filter((p) => p.packageName === app.packageName)
                .map((p) => (
                  <View key={p.packageName} style={{gap: 8}}>
                    {!!p.error && (
                      <Text accessibilityRole="alert" style={{color: palette.error, fontSize: 16}}>
                        {packageError(new Error(p.error), zh)}
                      </Text>
                    )}
                    {button(
                      `package-enabled-${p.packageName}`,
                      p.enabled ? (zh ? "禁用应用" : "Disable app") : zh ? "启用应用" : "Enable app",
                      () =>
                        void action(async () => {
                          setOpen(null)
                          await packageManager.setEnabled(p.packageName, !p.enabled)
                        }),
                    )}
                    {p.versions
                      .filter((v) => v.version !== p.active)
                      .map((v) => (
                        <View key={v.version}>
                          {button(
                            `package-switch-${p.packageName}-${v.version}`,
                            (zh ? "切换至版本 " : "Switch to version ") + v.version,
                            () =>
                              Alert.alert(
                                zh ? "切换应用版本？" : "Switch app version?",
                                zh
                                  ? `切换至 ${v.version}。正在运行的应用会重新启动。本地应用数据会保留，旧版本需要能够读取这些数据。`
                                  : `Switch to ${v.version}. A running app will restart. App data is retained and must be compatible with this version.`,
                                [
                                  {text: zh ? "取消" : "Cancel", style: "cancel"},
                                  {
                                    text: zh ? "切换" : "Switch",
                                    onPress: () =>
                                      void action(async () => {
                                        setOpen(null)
                                        await packageManager.rollback(p.packageName, v.version)
                                      }),
                                  },
                                ],
                              ),
                          )}
                        </View>
                      ))}
                  </View>
                ))}
              {view === "developer" &&
                app.packageName === FIXTURE_PACKAGE &&
                button("miniapp-fixture-result", zh ? "读取测试结果" : "Read test result", () =>
                  setMessage(fixtureStorageState() || (zh ? "等待应用完成存储测试" : "Waiting for storage test")),
                )}
              {button(`miniapp-uninstall-${app.packageName}`, zh ? "卸载" : "Uninstall", () =>
                Alert.alert(
                  zh ? "卸载此应用？" : "Uninstall this app?",
                  app.name +
                    (zh
                      ? "\n将移除所有版本，本地应用数据会保留。"
                      : "\nAll versions will be removed. Local app data is retained."),
                  [
                    {text: zh ? "取消" : "Cancel", style: "cancel"},
                    {
                      text: zh ? "卸载" : "Uninstall",
                      style: "destructive",
                      onPress: () => {
                        void action(async () => {
                          setOpen(null)
                          await uninstallLocalApp(app.packageName)
                        })
                      },
                    },
                  ],
                ),
              )}
            </View>
          ))}
      {!!message && (
        <Text testID="miniapp-result" accessibilityLiveRegion="polite" style={{color: palette.ink}}>
          {message}
        </Text>
      )}
    </View>
  )
}
