import {mkdirSync, writeFileSync} from "node:fs"
import path from "node:path"
import {androidNetworkSecurityConfig} from "../../aios/platform/network-policy"
import {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withAppBuildGradle,
  withMainApplication,
  type ConfigPlugin,
} from "@expo/config-plugins"

/** Expo incremental prebuild retains old tools:node="remove" declarations. */
export function restoreHostNetworkPermission(rows: AndroidConfig.Manifest.ManifestUsesPermission[] = []) {
  return [
    ...rows.filter((row) => row.$["android:name"] !== "android.permission.INTERNET"),
    {$: {"android:name": "android.permission.INTERNET"}},
  ]
}

const withAiosHost: ConfigPlugin = (config) => {
  config = withAppBuildGradle(config, (mod) => {
    // Debug is installable/debuggable, but includes its own production JS bundle.
    if (!mod.modResults.contents.includes("// AIOS: standalone debug bundle")) {
      mod.modResults.contents += "\n// AIOS: standalone debug bundle\nreact { debuggableVariants = [] }\n"
    }
    return mod
  })
  config = withMainApplication(config, (mod) => {
    const source = mod.modResults.contents
    if (!source.includes("useDevSupport = false")) {
      if (!source.includes("context = applicationContext,")) throw new Error("AIOS: unknown React Host template")
      mod.modResults.contents = source.replace(
        "context = applicationContext,",
        "context = applicationContext,\n      useDevSupport = false,",
      )
    }
    return mod
  })
  config = withDangerousMod(config, [
    "android",
    async (mod) => {
      const dir = path.join(mod.modRequest.platformProjectRoot, "app/src/main/res/xml")
      mkdirSync(dir, {recursive: true})
      writeFileSync(path.join(dir, "aios_network_security.xml"), androidNetworkSecurityConfig())
      return mod
    },
  ])
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest
    manifest.$["xmlns:tools"] = "http://schemas.android.com/tools"
    manifest["uses-permission"] = restoreHostNetworkPermission(manifest["uses-permission"])
    const baseApp = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults)
    baseApp.$["android:networkSecurityConfig"] = "@xml/aios_network_security"
    const foregroundName = "com.mentra.bluetoothsdk.services.ForegroundService"
    const services = baseApp.service ?? []
    const foreground = services.find((service) => service.$["android:name"] === foregroundName)
    if (foreground) Object.assign(foreground.$, {"android:stopWithTask": "false"})
    else {
      const service = {$: {"android:name": foregroundName, "android:stopWithTask": "false"}}
      services.push(service)
    }
    baseApp.service = services
    const app = baseApp as typeof baseApp & {provider?: {$: Record<string, string>}[]}
    const disabled = [
      "io.sentry.auto-init",
      "firebase_analytics_collection_enabled",
      "firebase_crashlytics_collection_enabled",
    ]
    app["meta-data"] = (app["meta-data"] ?? []).filter((row) => !disabled.includes(row.$["android:name"]))
    for (const name of disabled) {
      const metadata = {$: {"android:name": name, "android:value": "false", "tools:replace": "android:value"}}
      app["meta-data"].push(metadata)
    }
    app.provider = (app.provider ?? []).filter(
      (row) =>
        ![
          "io.sentry.android.core.SentryInitProvider",
          "io.sentry.android.core.SentryPerformanceProvider",
          "com.google.firebase.provider.FirebaseInitProvider",
        ].includes(row.$["android:name"]),
    )
    for (const name of [
      "io.sentry.android.core.SentryInitProvider",
      "io.sentry.android.core.SentryPerformanceProvider",
      "com.google.firebase.provider.FirebaseInitProvider",
    ]) {
      app.provider.push({$: {"android:name": name, "tools:node": "remove"}})
    }
    return mod
  })
}
export default withAiosHost
