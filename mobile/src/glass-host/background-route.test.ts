import {expect, test} from "bun:test"
import type {JsonObject, RuntimeSocket} from "../../../aios/packages/runtime-client/src/index"
import {RuntimeWorkbenchController, type WorkbenchTiming} from "./runtime-workbench"
import {createBackgroundFetch} from "./background-fetch"

const flush = async () => {for (let i = 0; i < 160; i++) await Promise.resolve()}

test("real route adoption, snapshot and run submission progress while ordinary timers are suspended", async () => {
  const savedTimeout = globalThis.setTimeout
  const savedClear = globalThis.clearTimeout
  const suspended = new Map<number, () => void>()
  let timerId = 0
  globalThis.setTimeout = ((fn: () => void) => {suspended.set(++timerId, fn); return timerId}) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => {suspended.delete(id)}) as unknown as typeof clearTimeout
  const timings: WorkbenchTiming[] = []
  const requests: {path: string; body: JsonObject}[] = []
  const commands: JsonObject[] = []
  const sessionId = "background-assistant"
  const controller = new RuntimeWorkbenchController({
    storage: {load: () => ({baseUrl: "https://example.test", token: "test-device", deviceId: "test-phone", label: "Test"}), save() {}},
    accountGatewayUrl: undefined,
    timing: event => timings.push(event),
    // Use the production adapter with native HTTP completion simulated.
    // The controller and stream implementation below are not mocked.
    fetch: createBackgroundFetch({
      cancelRuntimeJson() {},
      async requestRuntimeJson(_id, url, method, headers, bodyText) {
        const init = {method, headers, body: bodyText}
        const path = new URL(url).pathname
        const body: JsonObject = init.body ? JSON.parse(init.body) : {}
        requests.push({path, body})
        let value: unknown = {}
        if (path === "/api/v1/sessions" || path.endsWith("/history") || path === "/api/v1/mcp/input-requests") value = []
        else if (path === "/api/v1/platform/library") value = {products: []}
        else if (path === "/api/v1/capabilities") value = {schema_version: "aios2.capabilities/v1", contract_version: "d21.v1", agent_model_slots: 3, extensions: {}}
        else if (path === "/api/v1/phone/utterances") value = {route: {rule: 4, kind: "assistant", owner: "kola", session_id: sessionId}}
        else if (path === `/api/v1/sessions/${sessionId}/runs`) value = {run_id: "background-run", session_id: sessionId, status: "completed"}
        return {status: 200, statusText: "OK", url, headers: {"content-type": "application/json"}, body: JSON.stringify(value)}
      },
    }),
    socketFactory: () => {
      const socket: RuntimeSocket = {
        readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null,
        send(raw: string) {
          const command: JsonObject = JSON.parse(raw)
          commands.push(command)
          if (command.type === "session.runtime.snapshot.get") {
            // Native WebSocket delivery is independent of suspended UI timers.
            for (const reply of [
              {type: "session.permission_mode.snapshot", mode: "request_approval"},
              {type: "tool.approval.snapshot", requests: []},
              {type: "agent.activity.snapshot", activity: null, source: null},
            ]) socket.onmessage?.({data: JSON.stringify(reply)})
          }
        },
        close() {socket.onclose?.({code: 1000})},
      }
      return socket
    },
  })
  try {
    let completed = false
    let failure: unknown
    const flow = (async () => {
      await controller.reconnect()
      const route = await controller.selectRoute({text: "你好可乐九加九", wake: "kola"})
      expect(route?.route.session_id).toBe(sessionId)
      await controller.adoptRoute(route!)
      expect(controller.focusedSessionId()).toBe(sessionId)
      const lock = await controller.startUtterance({wake: true, target: {sessionId, activityId: null}, native: {utteranceId: "background-voice", timestamp: Date.now()}})
      await controller.submitUtterance(lock, "九加九等于多少")
      completed = true
    })().catch(error => {failure = error})
    await flush()
    expect(failure).toBeUndefined()
    expect(completed).toBe(true)
    expect(requests.find(item => item.path === "/api/v1/phone/utterances")?.body.deliver).toBe(false)
    expect(commands.filter(item => item.type === "session.runtime.snapshot.get").length).toBeGreaterThanOrEqual(2)
    expect(requests.filter(item => item.path.endsWith("/runs"))).toHaveLength(1)
    expect(timings.some(item => item.stage === "run_submit" && item.phase === "completed")).toBe(true)
    await flow
  } finally {
    controller.shutdown()
    globalThis.setTimeout = savedTimeout
    globalThis.clearTimeout = savedClear
  }
})
