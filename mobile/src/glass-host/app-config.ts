import type {ExpoConfig} from "@expo/config"

/**
 * AIOS Hub 的启动图标：开口的环 + 赭色渐变底（设计/AIOS-Hub-图标/，make_icon.py 重新生成）。
 * 图标上不放字。安卓用自适应三层；开屏用圆角那一张。
 */
const ICON = {
  full: "./assets/aios/launcher/icon.png",
  rounded: "./assets/aios/launcher/icon-rounded.png",
  foreground: "./assets/aios/launcher/foreground.png",
  background: "./assets/aios/launcher/background.png",
  monochrome: "./assets/aios/launcher/monochrome.png",
}

/** Independent Host: device LAN transports are enabled; upstream services are blocked separately. */
export function withAiosIdentity(base: Partial<ExpoConfig>): Partial<ExpoConfig> {
  const plugins = (base.plugins ?? [])
    .filter((plugin) => {
      const name = typeof plugin === "string" ? plugin : plugin[0]
      return ![
        "@sentry/react-native/expo",
        "@react-native-firebase/app",
        "expo-router",
        "./plugins/mapbox-nav-ios.ts",
        "./plugins/mapbox-nav-crust-link.ts",
        "expo-splash-screen",
      ].includes(name ?? "")
    })
    .map((plugin) => {
      if (Array.isArray(plugin) && plugin[0] === "expo-media-library") {
        return [
          plugin[0],
          {
            photosPermission: "允许 AIOS 保存眼镜照片。",
            savePhotosPermission: "允许 AIOS 保存眼镜照片。",
            isAccessMediaLocationEnabled: false,
          },
        ] as [string, Record<string, unknown>]
      }
      return plugin
    })
  return {
    ...base,
    name: "AIOS",
    slug: "aios-glass",
    scheme: "aios",
    icon: ICON.full,
    android: {
      ...base.android,
      package: "local.aios.glass",
      googleServicesFile: undefined,
      intentFilters: [],
      adaptiveIcon: {
        foregroundImage: ICON.foreground,
        backgroundImage: ICON.background,
        monochromeImage: ICON.monochrome,
        backgroundColor: "#BF6C47",
      },
      blockedPermissions: (base.android?.blockedPermissions ?? []).filter((p) => p !== "android.permission.INTERNET"),
      permissions: [...new Set([...(base.android?.permissions ?? []), "android.permission.INTERNET"])],
    },
    ios: {
      ...base.ios,
      bundleIdentifier: "local.aios.glass",
      googleServicesFile: undefined,
      appleTeamId: undefined,
      associatedDomains: [],
      icon: ICON.full,
      infoPlist: {
        NSBluetoothAlwaysUsageDescription: "AIOS 使用蓝牙连接你的眼镜。",
        NSBluetoothPeripheralUsageDescription: "AIOS 使用蓝牙连接你的眼镜。",
        NSMicrophoneUsageDescription: "AIOS 在你启用音频功能时使用麦克风。",
        NSCameraUsageDescription: "AIOS 在你启用拍摄时使用摄像头。",
        NSLocationWhenInUseUsageDescription: "AIOS 使用附近设备权限发现眼镜。",
      },
    },
    plugins: [
      ...plugins,
      ["expo-splash-screen", {image: ICON.rounded, imageWidth: 112, backgroundColor: "#f4f5f2"}],
      "./plugins/withAiosHost.ts",
    ],
    extra: {aiosGlassHost: true, mode: "local-anonymous"},
  }
}
