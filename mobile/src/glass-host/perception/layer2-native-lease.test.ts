import {Layer2NativeLeaseManager, type Layer2NativeLeaseTrace, type ReleasableLayer2Native} from "./layer2-native-lease"
const flush = async () => {for (let i = 0; i < 10; i++) await Promise.resolve()}
const deferred = <T>() => {let resolve!: (v: T) => void; const promise = new Promise<T>(r => {resolve = r}); return {promise, resolve}}
function raw(overrides: Partial<ReleasableLayer2Native> = {}): ReleasableLayer2Native {
  return {status: async () => ({available: true}), setConditions: async () => undefined,
    stageFile: async () => 1, score: async () => [], release: async () => undefined, ...overrides}
}

test("one native owner, release fences new calls and drains every accepted native operation", async () => {
  const status = deferred<{available: boolean}>(), config = deferred<void>(), stage = deferred<number>(), score = deferred<[]>()
  let released = 0
  const manager = new Layer2NativeLeaseManager(raw({status: () => status.promise, setConditions: () => config.promise,
    stageFile: () => stage.promise, score: () => score.promise, release: async () => {released++}}))
  const old = manager.acquire("legacy")
  const jobs = [old.native.status(), old.native.setConditions([]), old.native.stageFile("frame"), old.native.score(1)]
  const release = old.release()
  expect(() => manager.acquire("reality")).toThrow("LAYER2_NATIVE_BUSY")
  await expect(old.native.stageFile("late")).rejects.toThrow("LAYER2_NATIVE_LEASE_CLOSED")
  status.resolve({available: true}); config.resolve(); stage.resolve(1); await flush()
  expect(released).toBe(0)
  score.resolve([]); await Promise.all(jobs); await release
  expect(released).toBe(1)
  const next = manager.acquire("reality")
  expect(manager.owner).toBe("reality")
  await old.release()
  expect(manager.owner).toBe("reality")
  await next.release()
})

test("native release failure keeps ownership closed and cannot free another owner", async () => {
  const manager = new Layer2NativeLeaseManager(raw({release: async () => {throw new Error("release failed")}}))
  const old = manager.acquire("legacy")
  await expect(old.release()).rejects.toThrow("release failed")
  expect(manager.owner).toBe("legacy")
  expect(() => manager.acquire("reality")).toThrow("LAYER2_NATIVE_BUSY")
  await expect(old.native.status()).rejects.toThrow("LAYER2_NATIVE_LEASE_CLOSED")
})

test("failed native inference does not skip drain or leak ownership", async () => {
  const manager = new Layer2NativeLeaseManager(raw({score: async () => {throw new Error("score failed")}}))
  const lease = manager.acquire("reality")
  await expect(lease.native.score(1)).rejects.toThrow("score failed")
  await lease.release()
  expect(manager.owner).toBe(null)
})

test("trace correlates jobs and proves drain, release, then new ownership without recording payloads", async () => {
  const score = deferred<[]>(), releaseNative = deferred<void>()
  const events: Layer2NativeLeaseTrace[] = []
  let releaseCalls = 0
  const manager = new Layer2NativeLeaseManager(raw({score: () => score.promise,
    release: () => {releaseCalls++; return releaseNative.promise}}), event => events.push(event))
  const old = manager.acquire("legacy")
  const work = old.native.score(123)
  expect(work).toBe(score.promise)
  const closing = old.release()
  expect(events.map(e => e.stage)).toEqual(["acquire", "job.start", "release.begin"])
  expect(events[2].pending).toBe(1)
  expect(releaseCalls).toBe(0)
  expect(() => manager.acquire("reality")).toThrow("LAYER2_NATIVE_BUSY")
  score.resolve([]); await work; await flush()
  expect(releaseCalls).toBe(1)
  expect(events.at(-1)).toMatchObject({stage: "job.end", operation: "score", jobId: 1, status: "ok"})
  expect(() => manager.acquire("reality")).toThrow("LAYER2_NATIVE_BUSY")
  releaseNative.resolve(); await closing
  const next = manager.acquire("reality")
  expect(events.map(e => e.stage)).toEqual(["acquire", "job.start", "release.begin", "job.end", "release.complete", "acquire"])
  expect(new Set(events.slice(0, 5).map(e => e.leaseId)).size).toBe(1)
  expect(events[5].leaseId).not.toBe(events[0].leaseId)
  expect(events[4]).toMatchObject({owner: "legacy", pending: 0})
  expect(events[5].owner).toBe("reality")
  expect(Object.keys(events[1]).sort()).toEqual(["jobId", "leaseId", "operation", "owner", "stage"])
  await next.release()
})

test("throwing trace preserves native success, original errors, drain and release failure ownership", async () => {
  const nativeError = new Error("native error"), releaseError = new Error("release error")
  let releases = 0
  const events: Layer2NativeLeaseTrace[] = []
  const manager = new Layer2NativeLeaseManager(raw({
    stageFile: async () => 7, score: () => {throw nativeError},
    release: async () => {if (++releases === 2) throw releaseError},
  }), event => {events.push(event); throw new Error("logger failed")})
  const first = manager.acquire("legacy")
  await expect(first.native.status()).resolves.toEqual({available: true})
  await first.native.setConditions([])
  await expect(first.native.stageFile("private-path")).resolves.toBe(7)
  await expect(first.native.score(7)).rejects.toBe(nativeError)
  await first.release()
  expect(manager.owner).toBeNull()
  expect(events.filter(e => e.stage === "job.end").map(e => [e.operation, e.status])).toEqual([
    ["status", "ok"], ["setConditions", "ok"], ["stageFile", "ok"], ["score", "error"],
  ])
  expect(JSON.stringify(events)).not.toContain("private-path")
  const second = manager.acquire("reality")
  await expect(second.release()).rejects.toBe(releaseError)
  expect(events.at(-1)).toMatchObject({stage: "release.error", owner: "reality"})
  expect(manager.owner).toBe("reality")
  await expect(second.native.status()).rejects.toThrow("LAYER2_NATIVE_LEASE_CLOSED")
  expect(() => manager.acquire("other")).toThrow("LAYER2_NATIVE_BUSY")
})
