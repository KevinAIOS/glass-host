import {createMMKV} from "react-native-mmkv"

describe("Hub backend selection after an APK update", () => {
  const prefs = createMMKV({id: "aios.glass.source"})
  const original = process.env.EXPO_PUBLIC_AIOS_PHONE_API

  afterEach(() => {
    prefs.clearAll()
    if (original === undefined) delete process.env.EXPO_PUBLIC_AIOS_PHONE_API
    else process.env.EXPO_PUBLIC_AIOS_PHONE_API = original
  })

  it("ignores a developer URL saved by an older build, then persists an override for this build", () => {
    prefs.set("baseUrl.v1", "http://127.0.0.1:18001")
    process.env.EXPO_PUBLIC_AIOS_PHONE_API = "https://api.kevinaios.com:8443"

    jest.isolateModules(() => {
      const {hubSource, configureHubSource} = require("../data/source") as typeof import("../data/source")
      expect(hubSource().config).toEqual({kind: "http", baseUrl: "https://api.kevinaios.com:8443"})
      configureHubSource({kind: "http", baseUrl: "http://192.168.0.10:8000"})
      expect(prefs.getString("baseUrl.build.v1")).toBe("https://api.kevinaios.com:8443")
    })

    jest.isolateModules(() => {
      const {hubSource} = require("../data/source") as typeof import("../data/source")
      expect(hubSource().config).toEqual({kind: "http", baseUrl: "http://192.168.0.10:8000"})
    })

    process.env.EXPO_PUBLIC_AIOS_PHONE_API = "https://api-next.kevinaios.com"
    jest.isolateModules(() => {
      const {hubSource} = require("../data/source") as typeof import("../data/source")
      expect(hubSource().config).toEqual({kind: "http", baseUrl: "https://api-next.kevinaios.com"})
    })
  })
})
