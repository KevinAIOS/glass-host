import type {FetchTransport} from "../../../aios/packages/runtime-client/src/index"

type Init = Parameters<FetchTransport>[1] & {redirect?: "error" | "follow"}
export type RuntimeJsonHttpPort = {
  requestRuntimeJson(id: string, url: string, method: string, headers: Record<string, string>, body: string | null, redirect: string): Promise<{
    status: number; statusText: string; url: string; headers: Record<string, string>; body: string
  }>
  cancelRuntimeJson(id: string): void
}
let sequence = 0
const abortError = () => Object.assign(new Error("Runtime HTTP aborted"), {name: "AbortError"})

/** Native completion includes the entire body, without RN Activity timer hops.
 * Reuse the existing native module/pool; no global fetch replacement or retry.
 * Redirects fail closed even for default callers; Runtime endpoints are direct.
 */
export function createBackgroundFetch(native: RuntimeJsonHttpPort) {
  return (url: string, init: Init): Promise<Response> => new Promise((resolve, reject) => {
    const allowed = new Set(["method", "headers", "body", "signal", "redirect"])
    if (Object.keys(init).some(key => !allowed.has(key)) ||
        (init.redirect !== undefined && init.redirect !== "error" && init.redirect !== "follow") ||
        (init.body !== undefined && typeof init.body !== "string")) {
      reject(new TypeError("Unsupported Runtime HTTP options")); return
    }
    if (init.signal?.aborted) {reject(abortError()); return}
    if (typeof native.requestRuntimeJson !== "function" || typeof native.cancelRuntimeJson !== "function") {
      reject(new Error("Runtime native HTTP unavailable; install the current AIOS build")); return
    }
    const id = `${Date.now()}:${++sequence}:${Math.random().toString(36).slice(2)}`
    const trace = (() => {try {return new URL(url).pathname === "/api/v1/phone/perception/realtime-node/report"} catch {return false}})()
    const frameId = trace ? init.body?.slice(0, 4096).match(/"frame"\s*:\s*\{\s*"id"\s*:\s*"(phone-[0-9]+)"/)?.[1] : undefined
    const started = performance.now()
    // Correlate with native ID; never log request body, URL or credentials.
    const mark = (phase: string) => {if (trace) console.info("AIOS_REALITY_HTTP_JS", {id, frame_id: frameId, phase, elapsed_ms: performance.now() - started})}
    mark("invoke")
    let settled = false
    const cleanup = () => init.signal?.removeEventListener("abort", abort)
    const abort = () => {
      if (settled) return
      settled = true; cleanup()
      mark("abort")
      try {native.cancelRuntimeJson(id)} catch { /* Local rejection must still settle. */ }
      reject(abortError())
    }
    init.signal?.addEventListener("abort", abort, {once: true})
    if (init.signal?.aborted) {abort(); return}
    try {
      void native.requestRuntimeJson(id, url, init.method, init.headers, init.body ?? null, init.redirect ?? "follow").then(value => {
        mark(settled ? "late_completion" : "native_completion")
        if (settled) return
        settled = true; cleanup()
        try {
          const response = new Response([204, 205, 304].includes(value.status) || init.method.toUpperCase() === "HEAD" ? null : value.body,
            {status: value.status, statusText: value.statusText, headers: value.headers})
          Object.defineProperty(response, "url", {value: value.url})
          mark("response_ready")
          resolve(response)
        } catch (error) {reject(error)}
      }, error => {mark("native_failure"); if (!settled) {settled = true; cleanup(); reject(error)}})
    } catch (error) {settled = true; cleanup(); reject(error)}
  })
}

export function backgroundFetch(url: string, init: Init): Promise<Response> {
  // iOS retains its existing transport. The Android branch deliberately has no
  // fallback: an old binary must fail visibly, never freeze or follow redirects.
  if (require("react-native").Platform.OS !== "android") return fetch(url, init)
  const native = require("@mentra/bluetooth-sdk/internal").default as RuntimeJsonHttpPort
  return createBackgroundFetch(native)(url, init)
}
