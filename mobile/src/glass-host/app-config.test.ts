import {expect, test} from "bun:test"
import {withAiosIdentity} from "./app-config"
import {restoreHostNetworkPermission} from "../../plugins/withAiosHost"

test("AIOS identity removes upstream links, cloud plugins and restricts upstream services while preserving device networking", () => {
  const config = withAiosIdentity({
    name: "Mentra",
    android: {package: "com.mentra.mentra.cn", googleServicesFile: "firebase.json"},
    plugins: [
      "@react-native-firebase/app",
      ["@sentry/react-native/expo", {}],
      "expo-router",
      "./plugins/mapbox-nav-ios.ts",
      ["./modules/bluetooth-sdk/app.plugin.js", {analytics: false}],
    ],
  })
  expect(config.name).toBe("AIOS")
  expect(config.android?.package).toBe("local.aios.glass")
  expect(config.android?.blockedPermissions).not.toContain("android.permission.INTERNET")
  expect(config.android?.permissions).toContain("android.permission.INTERNET")
  expect(config.android?.intentFilters).toEqual([])
  expect(config.ios?.associatedDomains).toEqual([])
  expect(config.android?.googleServicesFile).toBeUndefined()
  const plugins = config.plugins?.map((p) => (typeof p === "string" ? p : p[0]))
  expect(plugins).not.toContain("expo-router")
  expect(plugins).not.toContain("@sentry/react-native/expo")
  expect(plugins).not.toContain("@react-native-firebase/app")
  expect(config.extra).toEqual({aiosGlassHost: true, mode: "local-anonymous"})
})

test("Incremental prebuild removes stale INTERNET removal markers without changing other permissions", () => {
  const bluetooth = {$: {"android:name": "android.permission.BLUETOOTH_CONNECT"}}
  const removedCamera = {$: {"android:name": "android.permission.CAMERA", "tools:node": "remove"}}
  const permissions = restoreHostNetworkPermission([
    bluetooth,
    removedCamera,
    {$: {"android:name": "android.permission.INTERNET", "tools:node": "remove"}},
    {$: {"android:name": "android.permission.INTERNET"}},
  ])
  expect(permissions).toEqual([bluetooth, removedCamera, {$: {"android:name": "android.permission.INTERNET"}}])
  expect(restoreHostNetworkPermission(permissions)).toEqual(permissions)
  expect(restoreHostNetworkPermission()).toEqual([{$: {"android:name": "android.permission.INTERNET"}}])
})

test("the launcher icon is AIOS's own: three adaptive layers, no wordmark file, files present", () => {
  const {existsSync} = require("node:fs") as typeof import("node:fs")
  const {join} = require("node:path") as typeof import("node:path")
  const config = withAiosIdentity({android: {}, ios: {}, plugins: []})
  const adaptive = config.android?.adaptiveIcon
  const splash = config.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen") as [string, {image: string}]
  const files = [config.icon, config.ios?.icon, adaptive?.foregroundImage, adaptive?.backgroundImage, adaptive?.monochromeImage, splash[1].image]
  for (const file of files) {
    expect(typeof file).toBe("string")
    expect(file).toStartWith("./assets/aios/launcher/")
    expect(existsSync(join(import.meta.dir, "../..", file as string))).toBe(true)
  }
})
