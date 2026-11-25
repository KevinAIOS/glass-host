import {expect, mock, test} from "bun:test"
import {fileSize, taskItemsLine} from "../data/tasks"

mock.module("../data/lan-fetch", () => ({lanFetch: () => Promise.reject(new Error("no native fetch in tests"))}))
const {HttpPhoneApi} = await import("../data/http")

test("task lines read like the rest of Assets", () => {
  expect(taskItemsLine([{item_id: "a", kind: "document", title: "要点", media_type: "text/markdown"},
    {item_id: "b", kind: "file", title: "Word", media_type: "application/x"}])).toBe("1 个文档 · 1 个文件")
  expect(taskItemsLine([])).toBe("一段说明")
  expect(fileSize(340 * 1024)).toBe("340 KB")
  expect(fileSize(3 * 1024 * 1024)).toBe("3.0 MB")
})

test("the phone asks for tasks as the signed-in user and downloads files with the same session", async () => {
  const calls: Array<{url: string; method?: string; auth?: string}> = []
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({url: String(input), method: init?.method, auth: headers.Authorization})
    const url = String(input)
    const body = url.endsWith("/tasks") ? {tasks: [{task_id: "t1", title: "Rokid 融资调研"}]}
      : url.includes("/tasks/deliveries") ? {deliveries: []}
      : url.includes("/tasks/t1") && init?.method === "DELETE" ? {ok: true}
      : {task_id: "t1", title: "Rokid 融资调研", deliveries: []}
    return new Response(JSON.stringify(body), {status: 200, headers: {"Content-Type": "application/json"}})
  }
  const api = new HttpPhoneApi("https://hub.test/", () => "tok", fetcher as never)
  expect((await api.tasks()).tasks[0].task_id).toBe("t1")
  expect((await api.task("t1")).title).toBe("Rokid 融资调研")
  expect((await api.deleteTask("t1", true)).ok).toBe(true)
  expect(calls.map((c) => c.url)).toEqual([
    "https://hub.test/api/v1/phone/tasks", "https://hub.test/api/v1/phone/tasks/t1",
    "https://hub.test/api/v1/phone/tasks/t1?confirmed=true"])
  expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true)
  const file = await api.taskFileRequest("ti_9")
  expect(file).toEqual({url: "https://hub.test/api/v1/phone/task-files/ti_9", headers: {Authorization: "Bearer tok"}})
})
