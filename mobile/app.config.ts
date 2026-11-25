import "tsx/cjs"
import type {ConfigContext, ExpoConfig} from "@expo/config"
import {withAiosIdentity} from "./src/glass-host/app-config"

/**
 * Host-only Expo config for this HAL/Host extract (NEW, internal draft).
 *
 * This is not the upstream Mentra store `mobile/app.config.ts`, which mixes
 * Mentra product variants, Firebase, Mapbox, store domains, and regional
 * packaging and is excluded from the candidate (BOUNDARY §4, EXCLUSIONS).
 *
 * Identity (name "AIOS", slug "aios-glass", scheme "aios", Android/iOS id
 * `local.aios.glass`, launcher icons) is applied by `withAiosIdentity()`.
 * When bundling, also set `EXPO_PUBLIC_AIOS_GLASS_HOST=1` so Metro / 
 * `mobile/index.js` select the Host entry. This file does not, by itself,
 * produce a production-signed APK or IPA. See BUILD-DEBUG.md.
 */
const version: string = require("./package.json").version
const buildNumber = process.env.HOST_BUILD_NUMBER?.trim() || "1"
const androidVersionCode = Number.parseInt(buildNumber, 10) || 1

module.exports = ({config}: ConfigContext): Partial<ExpoConfig> => {
  const result: Partial<ExpoConfig> = {
    ...config,
    version,
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    jsEngine: "hermes",
    assetBundlePatterns: ["**/*"],
    android: {
      ...config.android,
      versionCode: androidVersionCode,
    },
    ios: {
      ...config.ios,
      buildNumber,
    },
    plugins: [
      "./plugins/remove-ipad-orientations.js",
      "@mentra/crust",
      "./plugins/ios-pod-min-deployment-target.ts",
      ["./modules/bluetooth-sdk/app.plugin.js", {node: true, analytics: false}],
      "expo-asset",
      "expo-localization",
      "expo-font",
      [
        "expo-media-library",
        {
          photosPermission: "允许 AIOS 保存眼镜照片。",
          savePhotosPermission: "允许 AIOS 保存眼镜照片。",
          isAccessMediaLocationEnabled: false,
        },
      ],
      [
        "react-native-permissions",
        {
          iosPermissions: [
            "Camera",
            "Microphone",
            "Calendars",
            "CalendarsWriteOnly",
            "Bluetooth",
            "LocationAccuracy",
            "LocationWhenInUse",
            "Notifications",
            "PhotoLibrary",
            "PhotoLibraryAddOnly",
          ],
        },
      ],
      [
        "expo-camera",
        {
          cameraPermission: "AIOS 在你启用拍摄时使用摄像头。",
          recordAudioAndroid: true,
        },
      ],
      [
        "expo-build-properties",
        {
          android: {
            minSdkVersion: 29,
            targetSdkVersion: 35,
            compileSdkVersion: 36,
            enableCoreLibraryDesugaring: true,
          },
          ios: {deploymentTarget: "15.5"},
        },
      ],
      "@livekit/react-native-expo-plugin",
      "@config-plugins/react-native-webrtc",
      [
        "expo-location",
        {
          locationAlwaysAndWhenInUsePermission: "AIOS 使用附近设备权限发现眼镜。",
        },
      ],
      "expo-audio",
      ["expo-video", {supportsBackgroundPlayback: true, supportsPictureInPicture: true}],
      "expo-web-browser",
      "expo-image",
    ],
    experiments: {tsconfigPaths: true},
  }
  return withAiosIdentity(result)
}
