import {defineExperience, type ExperienceHandlers} from "../../../../modules/miniapp/src/experience"
import {CodeCamera, type CodeCameraDeps} from "../code-camera"
import {CodeRuntimeHost} from "../code-host"
import type {CodeConfig} from "../types"
import {exampleConfig, FakeApp, FakeClock, FakeHub, MemoryKv, OWNER, SLUG} from "./fake-hub"

/** A Host with the fake Hub and a fake App running the real SDK binding. */
export function harness(handlers: ExperienceHandlers, config: CodeConfig = exampleConfig(), camera?: Partial<CodeCameraDeps>) {
  const clock = new FakeClock(), hub = new FakeHub(clock), kv = new MemoryKv()
  const app = new FakeApp(() => defineExperience(handlers))
  const unmounts: unknown[] = [], spoken: string[] = [], notified: unknown[] = [], errors: unknown[] = []
  const host = new CodeRuntimeHost({
    request: hub.request, kv, clock, app,
    camera: host => new CodeCamera({kv, now: () => host.now(), available: async () => true, permitted: async () => true,
      take: async () => ({photo_ref: "pho_1", width: 640, height: 480}), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...camera}),
    local: {speak: async (_owner, text) => {spoken.push(text); return "played"}, notify: async item => {notified.push(item); return "posted"}, readPhoto: async () => ({base64: "AAAA", mime: "image/jpeg"})},
    unmount: async (owner, reason) => {unmounts.push([owner, reason])},
    userId: () => "user-1", report: error => errors.push(error),
  })
  app.host = host
  host.register(OWNER, SLUG, config)
  return {clock, hub, kv, app, host, unmounts, spoken, notified, errors, mount: (overrides = {}) => host.mounted(OWNER, hub.mountCode(overrides))}
}
