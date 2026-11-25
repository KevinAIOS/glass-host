import {expect, test} from "bun:test"
import {createDeviceStorage} from "./storage"
import {DeviceModels} from "../../modules/bluetooth-sdk/src/BluetoothSdk.types"

test("pairing store restores only identity and forget removes the record", () => {
  const data = new Map<string, string>()
  const kv = {
    getString: (k: string) => data.get(k),
    set: (k: string, v: string) => {
      data.set(k, v)
    },
    remove: (k: string) => data.delete(k),
  }
  const device = {id: "test", name: "Test glasses", model: DeviceModels.Simulated}
  const storage = createDeviceStorage(kv)
  expect(storage.load()).toBeNull()
  storage.save(device)
  expect(createDeviceStorage(kv).load()).toEqual(device)
  storage.save(null)
  expect(data.size).toBe(0)
  data.set("paired-device-v1", '{"model":"unknown"}')
  expect(() => storage.load()).toThrow("Invalid paired device")
  data.set("paired-device-v1", JSON.stringify({...device, connected: true, token: "untrusted-extra"}))
  expect(storage.load()).toEqual(device)
})
