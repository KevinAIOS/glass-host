import {expect, test} from "bun:test"
import {PhoneRealtimeController} from "./realtime-phone"

const flush = async () => {for (let i = 0; i < 100; i++) await Promise.resolve()}
function fixture() {
  let now = 1000
  let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
  const response = new Promise((yes, no) => {resolve = yes; reject = no})
  const logs: {event: string; detail: Record<string, unknown>}[] = []
  let submitted: {frame: {id: string}; result: {sequence: number}} | undefined
  const controller = new PhoneRealtimeController({
    native: {status: async () => ({available: true, version: "v1"}), setConditions: async () => {},
      stageFile: async () => 1, score: async () => [], release: async () => {}},
    legacy: () => ({start() {}, stop() {}, async stopAndDrain() {}, snapshot: () => ({}), traceLoadState: () => ({})}) as never,
    request: async (_path, method, body) => {
      if (method === "GET") return {protocol: "aios.realtime-node/v0", node_id: "phone", session_id: "session", revision: 1,
        lease_id: "lease", enabled: true, fps: 2, input_only: true, conditions: []}
      const b = body as {kind?: string; frame: {id: string}; result: {sequence: number}}
      if (b.kind === "configured") return {}
      submitted = b
      return response
    },
    lease: async () => ({lease_id: "lease"}), bus: {subscribe: () => () => {}, unsubscribe() {}},
    deviceKey: () => "device", canCompute: () => true, maxFps: () => 24, now: () => now,
    timers: {setInterval: () => 1, clearInterval() {}}, log: (event, detail) => logs.push({event, detail}), error() {},
  })
  return {controller, logs, resolve, reject, setNow: (value: number) => {now = value}, submitted: () => submitted}
}

for (const outcome of ["completed", "failed"] as const) {
  test(`report ${outcome} retains exact frame identity and duration without image content`, async () => {
    const f = fixture()
    f.controller.start(); await flush()
    await f.controller.tap("file", 1000)
    const jpeg = "cHJpdmF0ZS1pbWFnZS1jb250ZW50"
    expect(f.controller.frame({data: jpeg, mimeType: "image/jpeg", monotonicMs: 1000})).toBe(true)
    await flush()
    const body = f.submitted()!
    expect(body).toBeDefined()
    const started = f.logs.find(x => x.detail.stage === "report.started")!.detail
    expect(started.frame_id).toBe(body.frame.id)
    expect(started.sequence).toBe(body.result.sequence)
    expect(started.jpeg_chars).toBe(jpeg.length)
    f.setNow(9000)
    if (outcome === "completed") f.resolve({accepted: true, id: body.frame.id})
    else f.reject(Object.assign(new Error("private-error-message"), {name: "AbortError"}))
    await flush()
    const ended = f.logs.find(x => x.detail.stage === `report.${outcome}`)!.detail
    for (const key of ["frame_id", "sequence", "source_generation", "source_revision", "jpeg_chars"]) expect(ended[key]).toBe(started[key])
    expect(ended.elapsed_ms).toBe(8000)
    expect(ended.current).toBe(true)
    if (outcome === "completed") expect(ended.accepted).toBe(true)
    else expect(ended.code).toBe("AbortError")
    expect(JSON.stringify(f.logs)).not.toContain(jpeg)
    expect(JSON.stringify(f.logs)).not.toContain("private-error-message")
    await f.controller.stopAndDrain()
  })
}
