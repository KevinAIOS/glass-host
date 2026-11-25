import {beforeEach, expect, mock, test} from "bun:test"

mock.module("expo-file-system/legacy", () => ({documentDirectory: "file:///test/"}))

const values = new Map<string, string>()
const warmup = mock(async (_owner: string, _ms: number) => {})
mock.module("react-native-mmkv", () => ({createMMKV: () => ({getString: (key: string) => values.get(key),
  set: (key: string, value: string) => values.set(key, value), remove: (key: string) => values.delete(key)})}))
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {setSelectedBluetoothAudio: () => {}}}))
mock.module(`${import.meta.dir}/meta-native.ts`, () => ({requireMetaNative: () => ({warmup})}))
mock.module(`${import.meta.dir}/media-native.ts`, () => ({mediaStore: {}, mediaId: () => "test", readMediaChunk: () => {}}))

// Run this native-edge fixture separately: React Native dependencies are mocked,
// while the real meta-services permission/cancellation sequence is exercised.
const {metaDevice, setMetaPermissionSource} = await import(process.env.AIOS_WARMUP_TEST_SOURCE ?? `${import.meta.dir}/meta-services.ts`)
beforeEach(() => {warmup.mockClear(); setMetaPermissionSource(async () => true)})

test("warmup cancelled before authorization never probes permission or opens Native", async () => {
  const permission = mock(async () => true)
  setMetaPermissionSource(permission)
  const abort = new AbortController(); abort.abort()
  await expect(metaDevice.warmup("aios.perception.bus", 60000, abort.signal)).rejects.toThrow("OPERATION_CANCELLED")
  expect(permission).not.toHaveBeenCalled()
  expect(warmup).not.toHaveBeenCalled()
})

test("warmup cancelled during permission wait never opens Native after permission resolves", async () => {
  let allow!: (value: boolean) => void
  setMetaPermissionSource(() => new Promise<boolean>(resolve => {allow = resolve}))
  const abort = new AbortController()
  const pending = metaDevice.warmup("aios.perception.bus", 60000, abort.signal)
  abort.abort(); allow(true)
  await expect(pending).rejects.toThrow("OPERATION_CANCELLED")
  expect(warmup).not.toHaveBeenCalled()
})

test("authorized live warmup still calls the original Native API", async () => {
  await metaDevice.warmup("aios.perception.bus", 60000, new AbortController().signal)
  expect(warmup).toHaveBeenCalledTimes(1)
  expect(warmup).toHaveBeenCalledWith("aios.perception.bus", 60000)
})
