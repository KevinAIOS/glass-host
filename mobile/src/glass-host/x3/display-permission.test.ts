import {expect, test} from "bun:test"
import {ensureX3DevicePermission, ensureX3DisplayPermission} from "./display-permission"

function fixture() {
  const calls: string[] = []
  const state = {current: true, granted: false, consent: true, allowed: true}
  const ports = {
    current: () => state.current,
    granted: async () => state.granted,
    confirm: async () => {calls.push("confirm"); return state.consent},
    grant: async () => {calls.push("grant"); return state.allowed},
    refresh: async () => {calls.push("refresh")},
  }
  return {state, calls, ports}
}

test("existing consent refreshes compatibility without another prompt", async () => {
  const f = fixture(); f.state.granted = true
  await ensureX3DisplayPermission(f.ports)
  expect(f.calls).toEqual(["refresh"])
})
test("first display launch waits for explicit consent before granting and refreshing", async () => {
  const f = fixture()
  await ensureX3DisplayPermission(f.ports)
  expect(f.calls).toEqual(["confirm", "grant", "refresh"])
})
test("denial never grants permission or refreshes toward launch", async () => {
  const f = fixture(); f.state.consent = false
  await expect(ensureX3DisplayPermission(f.ports)).rejects.toThrow("display_permission_denied")
  expect(f.calls).toEqual(["confirm"])
})
test("late consent after disconnect or route change cannot grant", async () => {
  const f = fixture()
  f.ports.confirm = async () => {f.state.current = false; return true}
  await expect(ensureX3DisplayPermission(f.ports)).rejects.toThrow("device_changed")
  expect(f.calls).toEqual([])
})
test("permission refusal or revocation during grant prevents launch refresh", async () => {
  const f = fixture(); f.state.allowed = false
  await expect(ensureX3DisplayPermission(f.ports)).rejects.toThrow("display_permission_denied")
  expect(f.calls).toEqual(["confirm", "grant"])
})
test("route invalidation during capability refresh prevents successful completion", async () => {
  const f = fixture(); f.state.granted = true
  f.ports.refresh = async () => {f.state.current = false}
  await expect(ensureX3DisplayPermission(f.ports)).rejects.toThrow("device_changed")
})

test("camera launch requests Host consent before compatibility refresh", async () => {
  const f = fixture()
  await ensureX3DevicePermission(f.ports, "camera")
  expect(f.calls).toEqual(["confirm", "grant", "refresh"])
})
test("camera denial prevents refresh and reports the camera permission", async () => {
  const f = fixture(); f.state.consent = false
  await expect(ensureX3DevicePermission(f.ports, "camera")).rejects.toThrow("camera_permission_denied")
  expect(f.calls).toEqual(["confirm"])
})
test("late camera consent after device switch never grants the new device", async () => {
  const f = fixture()
  f.ports.confirm = async () => {f.state.current = false; return true}
  await expect(ensureX3DevicePermission(f.ports, "camera")).rejects.toThrow("device_changed")
  expect(f.calls).toEqual([])
})
