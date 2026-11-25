import {expect, mock, test} from "bun:test"
import type {Reader} from "../data/types"

mock.module("../data/lan-fetch", () => ({lanFetch: () => Promise.reject(new Error("no native fetch in tests"))}))
const {HttpPhoneApi} = await import("../data/http")

test("Experience Assets uses its slug filter and the returned saved output ID for Reader", async () => {
  const calls: {url: string; init?: RequestInit}[] = []
  const outputId = "out_saved001"
  const experience = {slug: "pill-reminder", name: "记得吃药"}
  const reader: Reader = {schema_version: "v1alpha", output_id: outputId, experience, cited: {},
    output: {schema_version: "v1alpha", format: "list", title: "服药记录", body: {items: [{text: "今天已服药"}]}}}
  const api = new HttpPhoneApi("http://aios.test:8000", () => "session", async (input, init) => {
    calls.push({url: String(input), init})
    return new Response(JSON.stringify(calls.length === 1
      ? {schema_version: "v1alpha", items: [{output_id: outputId, experience, format: "list", title: "服药记录", created_at: 1790000000000}]}
      : reader), {status: 200, headers: {"Content-Type": "application/json"}})
  })
  const outputs = await api.assets({experience: experience.slug})
  expect(await api.asset(outputs.items[0].output_id)).toEqual(reader)
  expect(calls.map(call => call.url)).toEqual([
    "http://aios.test:8000/api/v1/phone/assets?experience=pill-reminder",
    "http://aios.test:8000/api/v1/phone/assets/out_saved001",
  ])
  expect(calls.every(call => (call.init?.headers as Record<string, string>).Authorization === "Bearer session")).toBe(true)
})
