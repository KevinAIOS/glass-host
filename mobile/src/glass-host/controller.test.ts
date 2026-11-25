import {describe, expect, test, mock} from "bun:test"
import {GlassHostController} from "./controller"
import {GlassPlatform} from "../../../aios/platform/facade"
import {
  NativeHostPort,
  unknownPermissions,
  type NativeDeviceStorage as DeviceStorage,
} from "../../../aios/adapters/mentra/host-port"
import type {BluetoothSdkPublicModule} from "../../modules/bluetooth-sdk/src/BluetoothSdk.types"
import {zh} from "./copy"
import {DeviceModels} from "../../modules/bluetooth-sdk/src/BluetoothSdk.types"
import type {Device, PublicGlassesStatus} from "../../modules/bluetooth-sdk/src"

function memoryStorage(): DeviceStorage {
  let saved: Device | null = null
  return {
    load: () => saved,
    save: (device) => {
      saved = device
    },
  }
}
function fixture(storage = memoryStorage()) {
  let device: Device | null = null
  let connection: PublicGlassesStatus["connection"] = {state: "disconnected"}
  let statusListener: (status: Partial<PublicGlassesStatus>) => void = () => {}
  let removed = 0
  const sdk = {
    getGlassesStatus: mock(async () => ({connection} as PublicGlassesStatus)),
    getDefaultDevice: mock(async () => device),
    setDefaultDevice: mock(async (next: Device | null) => {
      device = next
    }),
    subscribeGlassesStatus: (fn: (status: Partial<PublicGlassesStatus>) => void) => {
      statusListener = fn
      return () => {
        removed++
      }
    },
    addListener: mock(() => ({
      remove() {
        removed++
      },
    })),
    startScan: mock(async () => {}),
    stopScan: mock(async () => {}),
    scan: mock(async () => [] as Device[]),
    connect: mock(async (next: Device) => {
      device = next
      connection = {state: "connected", fullyBooted: true}
    }),
    connectDefault: mock(async () => {
      if (!device) throw new Error("No default device")
      connection = {state: "connected", fullyBooted: true}
    }),
    disconnect: mock(async () => {
      connection = {state: "disconnected"}
    }),
    forget: mock(async () => {
      device = null
      connection = {state: "disconnected"}
    }),
    displayText: mock(async (_text: string) => {}),
  }
  const controller = new GlassHostController(
    new GlassPlatform(
      new NativeHostPort(sdk as unknown as BluetoothSdkPublicModule, storage, {permissions: unknownPermissions}),
    ),
    zh,
  )
  return {
    controller,
    storage,
    sdk,
    statusListener: () => statusListener({connection}),
    removed: () => removed,
    externalDisconnect: () => {
      connection = {state: "disconnected"}
      statusListener({connection})
    },
  }
}
async function paired() {
  const f = fixture()
  await f.controller.start()
  expect(await f.controller.search("aios.device.simulator")).toBe(true)
  expect(await f.controller.pair(f.controller.getSnapshot().candidates[0])).toBe(true)
  return f
}
describe("AIOS local Host", () => {
  test("a fresh process restores identity without restoring connection or output", async () => {
    const {controller, storage} = await paired()
    await controller.simulateButton()
    const identity = storage.load()
    controller.stop()
    const restarted = fixture(storage)
    await restarted.controller.start()
    expect(restarted.sdk.setDefaultDevice).toHaveBeenCalledWith(identity)
    expect(restarted.controller.getSnapshot().device?.id).toEqual(identity?.id)
    expect(restarted.controller.ready).toBe(false)
    expect(restarted.controller.getSnapshot().output).toBe("")
    expect(restarted.controller.getSnapshot().events).toEqual([])
    expect(restarted.sdk.connectDefault).not.toHaveBeenCalled()
    expect(await restarted.controller.reconnect()).toBe(true)
    expect(restarted.controller.ready).toBe(true)
    await restarted.controller.forget()
    restarted.controller.stop()
    const forgotten = fixture(storage)
    await forgotten.controller.start()
    expect(forgotten.controller.getSnapshot().device).toBeNull()
    expect(forgotten.sdk.setDefaultDevice).not.toHaveBeenCalled()
  })
  test("persistence failure is visible and does not claim a completed pairing action", async () => {
    const storage = memoryStorage()
    storage.save = () => {
      throw new Error("disk write failed")
    }
    const {controller} = fixture(storage)
    await controller.start()
    await controller.search("aios.device.simulator")
    expect(await controller.pair(controller.getSnapshot().candidates[0])).toBe(false)
    expect(controller.getSnapshot().error).toBe(zh.storageFailed)
    expect(controller.getSnapshot().phase).toBe("idle")
  })
  test("cold startup has no implicit scan or connection", async () => {
    const {controller, sdk} = fixture()
    await controller.start()
    expect(controller.getSnapshot().device).toBeNull()
    expect(sdk.connect).not.toHaveBeenCalled()
    expect(sdk.startScan).not.toHaveBeenCalled()
    controller.stop()
  })
  test("explicit simulator discovery pairs through the native SDK", async () => {
    const {controller, sdk} = await paired()
    expect(sdk.startScan).toHaveBeenCalledWith(DeviceModels.Simulated)
    expect(sdk.stopScan).toHaveBeenCalledTimes(1)
    expect(controller.ready).toBe(true)
    expect(controller.getSnapshot().candidates).toEqual([])
  })
  test("simulated input reaches the SDK output and keeps both events", async () => {
    const {controller, sdk} = await paired()
    expect(await controller.simulateButton()).toBe(true)
    expect(sdk.displayText).toHaveBeenCalledWith(zh.response, undefined, undefined, undefined)
    expect(controller.getSnapshot().events.map((r) => r.kind)).toEqual(["output", "input"])
    expect(controller.getSnapshot().output).toBe(zh.response)
  })
  test("disconnected input cannot issue an output", async () => {
    const {controller, sdk} = await paired()
    await controller.disconnect()
    expect(await controller.simulateButton()).toBe(false)
    expect(sdk.displayText).not.toHaveBeenCalled()
    expect(controller.getSnapshot().error).toBe(zh.connectFirst)
  })
  test("disconnect retains identity, clears preview and permits ready reconnect", async () => {
    const {controller} = await paired()
    await controller.simulateButton()
    const identity = controller.getSnapshot().device
    await controller.disconnect()
    expect(controller.getSnapshot().connection.state).toBe("disconnected")
    expect(controller.getSnapshot().device).toEqual(identity)
    expect(controller.getSnapshot().output).toBe("")
    expect(await controller.reconnect()).toBe(true)
    expect(controller.ready).toBe(true)
  })
  test("forget clears local device view and default reconnect fails", async () => {
    const {controller} = await paired()
    await controller.simulateButton()
    await controller.forget()
    expect(controller.getSnapshot().device).toBeNull()
    expect(controller.getSnapshot().output).toBe("")
    expect(controller.getSnapshot().events).toEqual([])
    expect(await controller.reconnect()).toBe(false)
    expect(controller.getSnapshot().phase).toBe("idle")
  })
  test("native output failure cannot produce a successful preview", async () => {
    const {controller, sdk} = await paired()
    sdk.displayText.mockImplementation(async () => {
      throw new Error("transport closed")
    })
    expect(await controller.simulateButton()).toBe(false)
    expect(controller.getSnapshot().output).toBe("")
    expect(controller.getSnapshot().events.map((r) => r.kind)).toEqual(["input"])
  })
  test("native status updates refresh the view without polling and unsubscribe on stop", async () => {
    const {controller, externalDisconnect, removed} = await paired()
    externalDisconnect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(controller.getSnapshot().connection.state).toBe("disconnected")
    controller.stop()
    expect(removed()).toBeGreaterThanOrEqual(13)
  })
  test("parallel commands are rejected while an action is pending", async () => {
    const {controller, sdk} = await paired()
    let finish!: () => void
    sdk.displayText.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const output = controller.simulateButton()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await controller.disconnect()).toBe(false)
    expect(sdk.disconnect).not.toHaveBeenCalled()
    finish()
    expect(await output).toBe(true)
  })
})
