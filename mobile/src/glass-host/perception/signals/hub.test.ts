import {expect, test} from "bun:test"
import {SignalHub} from "./hub"
import {MemorySignalReporter, SignalUplink, SocketSignalReporter} from "./reporter"
import {validateSignalReading} from "../validate"

test("readings say why they are unavailable and only real changes are announced", () => {
  let time = 1000
  const hub = new SignalHub(() => time)
  const seen: string[] = []
  hub.subscribe(reading => seen.push(`${reading.signal}=${reading.available ? String(reading.value) : reading.unavailable_reason}`))
  expect(hub.read("glasses.battery")).toEqual({schema_version: "v1alpha", signal: "glasses.battery", available: false, unavailable_reason: "no_data_yet", as_of: 1000})
  expect(hub.read("head.dwell_time")).toMatchObject({available: false, unavailable_reason: "not_supported"})
  hub.set("glasses.battery", 80); hub.set("glasses.battery", 80.4); hub.set("glasses.battery", 79)
  hub.set("audio.noise_level", 40); hub.set("audio.noise_level", 41); hub.set("audio.noise_level", 44)
  hub.set("head.position", "up"); hub.set("head.position", "up"); hub.set("head.position", "down")
  hub.unavailable("calendar.in_meeting", "permission_denied"); hub.unavailable("calendar.in_meeting", "permission_denied")
  hub.set("not.a.signal", 1)
  expect(seen).toEqual(["glasses.battery=80", "glasses.battery=79", "audio.noise_level=40", "audio.noise_level=44", "head.position=up", "head.position=down", "calendar.in_meeting=permission_denied"])
  expect(hub.read("head.position", false)).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  expect(hub.value("head.position")).toBe("down")
  expect(hub.value("calendar.in_meeting")).toBeUndefined()
  for (const reading of hub.readings()) expect(validateSignalReading(reading).ok).toBe(true)
  expect(hub.readings()).toHaveLength(25)
})

test("the uplink coalesces changes into one batch per window and can resync everything known", () => {
  let time = 0
  const timers: Array<{fn: () => void; at: number}> = []
  const hub = new SignalHub(() => time)
  const reporter = new MemorySignalReporter()
  const uplink = new SignalUplink(hub, reporter, {setTimeout: (fn, ms) => {timers.push({fn, at: time + ms}); return timers.length}, clearTimeout: () => {}}, 500)
  uplink.start()
  hub.set("glasses.battery", 50); hub.set("glasses.battery", 40); hub.set("phone.in_call", true)
  expect(reporter.batches).toHaveLength(0)
  time = 500; timers.splice(0).forEach(t => t.fn())
  expect(reporter.batches).toHaveLength(1)
  expect(reporter.batches[0].map(r => [r.signal, r.value])).toEqual([["glasses.battery", 40], ["phone.in_call", true]])
  hub.unavailable("phone.screen", "not_supported")
  uplink.resync()
  expect(reporter.latest().map(r => r.signal).sort()).toEqual(["glasses.battery", "phone.in_call", "phone.screen"])
  expect(reporter.batches).toHaveLength(2)
  uplink.close()
  hub.set("glasses.battery", 10)
  expect(reporter.batches).toHaveLength(2)
})

test("the socket reporter keeps a batch until the socket accepts it", () => {
  let open = false
  const sent: unknown[] = []
  const reporter = new SocketSignalReporter(message => {if (!open) return false; sent.push(message); return true})
  reporter.report([{schema_version: "v1alpha", signal: "phone.battery", available: true, value: 90, as_of: 1}])
  expect(sent).toHaveLength(0)
  reporter.report([{schema_version: "v1alpha", signal: "phone.battery", available: true, value: 85, as_of: 2}])
  open = true; reporter.flush()
  expect(sent).toEqual([{schema_version: "v1alpha", type: "signals", readings: [{schema_version: "v1alpha", signal: "phone.battery", available: true, value: 85, as_of: 2}]}])
})
