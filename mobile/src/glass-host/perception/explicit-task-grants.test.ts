import {expect, test} from "bun:test"
import {ExplicitTaskGrants} from "./explicit-task-grants"

test("durable grants require exact source, account, installation and pause epoch", () => {
  const data = new Map<string, any>()
  const kv = {get: <T>(key: string) => data.get(key) as T, set: (key: string, value: unknown) => {data.set(key, value)}, delete: (key: string) => {data.delete(key)}}
  const scope = {source: "https://hub", userId: "u", pauseEpoch: 4}
  new ExplicitTaskGrants(kv).grant("pill", "digest", scope)
  const cold = new ExplicitTaskGrants(kv)
  expect(cold.allows("pill", "digest", scope)).toBe(true)
  for (const changed of [{...scope, source: "https://other"}, {...scope, userId: "other"}, {...scope, pauseEpoch: 5}]) expect(cold.allows("pill", "digest", changed)).toBe(false)
  expect(cold.allows("pill", "upgrade", scope)).toBe(false)
  cold.reconcile(new Map(), scope)
  expect(cold.allows("pill", "digest", scope)).toBe(false)
  cold.grant("pill", "digest", scope)
  cold.revoke("pill")
  expect(new ExplicitTaskGrants(kv).allows("pill", "digest", scope)).toBe(false)
})
