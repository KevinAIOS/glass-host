import {Platform} from "react-native"
import Crust from "@mentra/crust"

/** Route only private IPv4 backend URLs through the native network selector. */
export const lanFetch: (...args: Parameters<typeof fetch>) => Promise<Response> = async (input, init) => {
  if (Platform.OS !== "android" || typeof input !== "string") return fetch(input, init)
  let host: string
  try {
    host = new URL(input).hostname
  } catch {
    return fetch(input, init)
  }
  const octets = host.split(".").map(Number)
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255) ||
      !(octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168))) return fetch(input, init)

  const headers: Record<string, string> = {}
  new Headers(init?.headers).forEach((value, name) => { headers[name] = value })
  const signal = init?.signal
  if (signal?.aborted) throw new Error("Request aborted")
  let rejectOnAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(new Error("Request aborted"))
    signal?.addEventListener("abort", rejectOnAbort, {once: true})
  })
  try {
    const result = await Promise.race([
      Crust.nativeHttpRequest(init?.method ?? "GET", input, headers, typeof init?.body === "string" ? init.body : null),
      aborted,
    ])
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      statusText: result.statusText,
      headers: new Headers(result.headers),
      text: async () => result.body,
      json: async () => JSON.parse(result.body),
    } as Response
  } finally {
    if (rejectOnAbort) signal?.removeEventListener("abort", rejectOnAbort)
  }
}
