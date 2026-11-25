import {afterEach, beforeEach, expect, mock, spyOn, test} from "bun:test"
import type {CapturedMedia} from "../../../aios/platform/media-store"
import type {MediaOptions, MediaStatus} from "../../../aios/adapters/meta/media-controller"

// Import the actual device-resources authorization and media controller. Native
// device/I/O ports are isolated; no real microphone, camera or network is used.
let selected = true
let permission = true
let serial = 0
let clock = 0
let onSleep: (() => void) | undefined
let warmOwner: string | null = null
let state: MediaStatus = {state: "idle"}
let route: {state: string; targetName: string | null} = {state: "recording", targetName: "selected-glasses"}
let finish!: (value: CapturedMedia & MediaStatus) => void
let finished: Promise<CapturedMedia & MediaStatus>
const settings = new Map<string, string>()
const timeouts = new Map<number, () => void>()
const intervals = new Map<number, () => void>()
const updateBluetoothSettings = mock(async () => {})
const getSelectedBluetoothAudio = mock(() => route)
const setSelectedBluetoothAudio = mock(() => {})
const startExternallyManagedStream = mock(async (params: {captureAudio?: boolean; streamId: string}) => {
  if (params.captureAudio === false)
    throw Object.assign(new Error("UNSUPPORTED_OPERATION"), {code: "UNSUPPORTED_OPERATION"})
  return {streamId: params.streamId, status: "streaming", success: true}
})
const cameraAllowed = mock(async () => {
  if (!permission) throw Object.assign(new Error("PERMISSION_DENIED"), {code: "PERMISSION_DENIED"})
})
const nativeStart = mock(async (owner: string, id: string, options: MediaOptions) => {
  if (warmOwner) throw Object.assign(new Error("CAMERA_BUSY"), {code: "CAMERA_BUSY"})
  state = {owner, id, kind: options.kind, state: "streaming"}
  return state
})
const nativeStop = mock(async (owner: string, id: string, cancel: boolean) => {
  if (state.owner !== owner || state.id !== id) throw new Error("MEDIA_NOT_OWNED")
  state = {...state, state: cancel ? "cancelled" : "stopped"}
  finish({
    ...state,
    uri: "file:///isolated.mp4",
    bytes: 1,
    width: 504,
    height: 896,
    source: "video_recording",
    mime_type: "video/mp4",
    device_id: "isolated-meta",
    sdk_version: "1.0.0",
    elapsed_ms: 0,
    frame_age_ms: 0,
  })
  return state
})
const nativeCancel = mock(async (owner: string | null) => {
  if (owner === warmOwner) warmOwner = null
  if (owner === state.owner && state.id) await nativeStop(owner!, state.id, true)
})
const timers = {
  setTimeout(fn: () => void, ms: number) {
    const token = ++serial
    timeouts.set(token, fn)
    // Only advance authorization polling, not the microphone debounce.
    if (ms === 100)
      queueMicrotask(() => {
        if (!timeouts.delete(token)) return
        clock += ms
        onSleep?.()
        fn()
      })
    return token
  },
  clearTimeout(token: number) {
    timeouts.delete(token)
  },
  setInterval(fn: () => void) {
    const token = ++serial
    intervals.set(token, fn)
    return token
  },
  clearInterval(token: number) {
    intervals.delete(token)
  },
}
mock.module("@mentra/bluetooth-sdk/internal", () => ({
  default: {
    updateBluetoothSettings,
    getSelectedBluetoothAudio,
    setSelectedBluetoothAudio,
    startExternallyManagedStream,
    sendExternallyManagedStreamKeepAlive: async () => {},
    stopStream: async () => ({}),
    addListener: () => ({remove() {}}),
  },
}))
mock.module("@mentra/bluetooth-sdk/photo-receiver", () => ({default: {}}))
mock.module("react-native", () => ({
  PermissionsAndroid: {PERMISSIONS: {RECORD_AUDIO: "record_audio"}, check: async () => true},
}))
mock.module("react-native-mmkv", () => ({
  createMMKV: () => ({
    getString: (key: string) => settings.get(key),
    set: (key: string, value: string) => settings.set(key, value),
  }),
}))
mock.module(`${import.meta.dir}/../../modules/engine/src/stores/glasses.ts`, () => ({
  useGlassesStore: {
    getState: () => ({connection: {state: "connected"}}),
    subscribe: () => () => {},
  },
}))
mock.module(`${import.meta.dir}/../../modules/engine/src/utils/timers/index.ts`, () => ({BgTimer: timers}))
mock.module(`${import.meta.dir}/routed-photo-coordinator.ts`, () => ({RoutedPhotoCoordinator: class {}}))
mock.module(`${import.meta.dir}/meta-services.ts`, () => ({isMetaSelected: () => selected, cameraAllowed}))
mock.module(`${import.meta.dir}/meta-native.ts`, () => ({
  requireMetaNative: () => ({
    mediaStart: nativeStart,
    mediaWait: () => finished,
    mediaStop: nativeStop,
    cancel: nativeCancel,
    mediaKeepalive() {},
    mediaAudio() {},
    mediaSnapshot: () => state,
  }),
}))
mock.module(`${import.meta.dir}/media-native.ts`, () => ({
  mediaId: () => `isolated-${++serial}`,
  mediaStore: {cancelCaptures: async () => {}},
}))

const {metaMedia, micStateCoordinator, phoneStreamCoordinator} = await import("./device-resources")
let now: ReturnType<typeof spyOn>
beforeEach(() => {
  selected = true
  permission = true
  clock = 0
  onSleep = undefined
  warmOwner = null
  route = {state: "recording", targetName: "selected-glasses"}
  state = {state: "idle"}
  finished = new Promise((resolve) => {
    finish = resolve
  })
  settings.clear()
  timeouts.clear()
  intervals.clear()
  micStateCoordinator.reset()
  now = spyOn(performance, "now").mockImplementation(() => clock)
  for (const fn of [
    updateBluetoothSettings,
    getSelectedBluetoothAudio,
    setSelectedBluetoothAudio,
    startExternallyManagedStream,
    cameraAllowed,
    nativeStart,
    nativeStop,
    nativeCancel,
  ])
    fn.mockClear()
})
afterEach(async () => {
  await metaMedia.cancel()
  micStateCoordinator.reset()
  timeouts.clear()
  intervals.clear()
  now.mockRestore()
})
const key = () => `stream-${++serial}`
const options = {kind: "stream" as const, captureAudio: false, destination: "rtmp://isolated.invalid/live"}
const listening = (owner = "aios.runtime.voice", pcm = true) =>
  micStateCoordinator.setOwnerRequirements(owner, {pcm, lc3: !pcm})

for (const pcm of [true, false]) {
  test(`video-only starts with existing ${
    pcm ? "Kola PCM" : "miniapp LC3"
  } demand and leaves microphone ownership untouched`, async () => {
    listening(pcm ? "aios.runtime.voice" : "miniapps", pcm)
    const before = micStateCoordinator.requirements()
    const id = key()
    await expect(metaMedia.start("local.aios.live", id, options)).resolves.toMatchObject({state: "streaming"})
    expect(nativeStart).toHaveBeenCalledTimes(1)
    expect(nativeStart.mock.calls[0][2].captureAudio).toBe(false)
    expect(micStateCoordinator.requirements()).toEqual(before)
    expect(updateBluetoothSettings).not.toHaveBeenCalled()
    expect(setSelectedBluetoothAudio).not.toHaveBeenCalled()
    await metaMedia.stop("local.aios.live", id)
    expect(micStateCoordinator.requirements()).toEqual(before)
  })
}

test("video-only waits for the selected HFP route before opening DAT without switching or stopping it", async () => {
  listening()
  route = {state: "starting", targetName: "selected-glasses"}
  onSleep = () => {
    expect(nativeStart).not.toHaveBeenCalled()
    route = {state: "recording", targetName: "selected-glasses"}
  }
  await metaMedia.start("local.aios.live", key(), options)
  expect(clock).toBe(100)
  expect(nativeStart).toHaveBeenCalledTimes(1)
  expect(micStateCoordinator.requirements()).toEqual({pcm: true, lc3: false})
  expect(setSelectedBluetoothAudio).not.toHaveBeenCalled()
})

test("video-only without microphone demand does not wait for or select HFP", async () => {
  route = {state: "idle", targetName: null}
  await metaMedia.start("local.aios.live", key(), options)
  expect(clock).toBe(0)
  expect(getSelectedBluetoothAudio).not.toHaveBeenCalled()
  expect(setSelectedBluetoothAudio).not.toHaveBeenCalled()
  expect(micStateCoordinator.requirements()).toEqual({pcm: false, lc3: false})
})

test("the existing bounded HFP wait still allows video after its deadline without touching microphone demand", async () => {
  listening()
  route = {state: "starting", targetName: "selected-glasses"}
  await metaMedia.start("local.aios.live", key(), options)
  expect(clock).toBe(4000)
  expect(nativeStart).toHaveBeenCalledTimes(1)
  expect(micStateCoordinator.requirements()).toEqual({pcm: true, lc3: false})
  expect(updateBluetoothSettings).not.toHaveBeenCalled()
  expect(setSelectedBluetoothAudio).not.toHaveBeenCalled()
})

test("a released microphone demand exits the HFP wait without acquiring another owner", async () => {
  listening()
  route = {state: "starting", targetName: "selected-glasses"}
  onSleep = () => micStateCoordinator.setOwnerRequirements("aios.runtime.voice", {pcm: false, lc3: false})
  await metaMedia.start("local.aios.live", key(), options)
  expect(clock).toBe(100)
  expect(micStateCoordinator.requirements()).toEqual({pcm: false, lc3: false})
  expect(setSelectedBluetoothAudio).not.toHaveBeenCalled()
})

test("camera permission rejection still precedes native release and start", async () => {
  listening()
  permission = false
  await expect(metaMedia.start("local.aios.live", key(), options)).rejects.toMatchObject({code: "PERMISSION_DENIED"})
  expect(nativeCancel).not.toHaveBeenCalled()
  expect(nativeStart).not.toHaveBeenCalled()
  expect(micStateCoordinator.requirements()).toEqual({pcm: true, lc3: false})
})

test("a requested stream audio track remains unsupported", async () => {
  listening()
  await expect(metaMedia.start("local.aios.live", key(), {...options, captureAudio: true})).rejects.toMatchObject({
    code: "UNSUPPORTED_OPERATION",
  })
  expect(nativeCancel).not.toHaveBeenCalled()
  expect(nativeStart).not.toHaveBeenCalled()
})

test("another native camera owner stays busy and is never released by video-only", async () => {
  listening()
  warmOwner = "aios.perception.bus"
  await expect(metaMedia.start("local.aios.live", key(), options)).rejects.toMatchObject({code: "CAMERA_BUSY"})
  expect(nativeStart).toHaveBeenCalledTimes(1)
  expect(nativeCancel.mock.calls).toEqual([["local.aios.live"]])
  expect(warmOwner).toBe("aios.perception.bus")
  expect(micStateCoordinator.requirements()).toEqual({pcm: true, lc3: false})
})

test("the active media controller owner still rejects competing starts before native release", async () => {
  listening()
  await metaMedia.start("local.aios.live", key(), options)
  await expect(metaMedia.start("other-app", key(), options)).rejects.toMatchObject({code: "CAMERA_BUSY"})
  expect(nativeStart).toHaveBeenCalledTimes(1)
  expect(nativeCancel.mock.calls).toEqual([["local.aios.live"]])
})

test("non-Meta SKU keeps the existing stream path and its unsupported-video-only error", async () => {
  selected = false
  listening("miniapps")
  await expect(
    phoneStreamCoordinator.startUnmanaged("local.aios.live", {
      streamId: key(),
      streamUrl: options.destination,
      captureAudio: false,
    }),
  ).rejects.toMatchObject({code: "UNSUPPORTED_OPERATION"})
  expect(startExternallyManagedStream).toHaveBeenCalledTimes(1)
  expect(cameraAllowed).not.toHaveBeenCalled()
  expect(nativeStart).not.toHaveBeenCalled()
  expect(micStateCoordinator.requirements()).toEqual({pcm: true, lc3: false})
})
