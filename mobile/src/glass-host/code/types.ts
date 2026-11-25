/** Phone-side shapes of the code Experience contract (契约 v1 §2.2, §5). Wire types come from the SDK. */
import type {CodeEvent, Json, TimerView} from "../../../modules/miniapp/src/experience"

export type {CodeEvent, Json, TimerView}

/** `launch_config().code`: the public view of `CodeBlock`, from `.../experience-config`. */
export type CodeConfig = {
  schema_version: "aios.code/v1"
  sdk: string
  capabilities: string[]
  phone?: {package_name: string; version: string; digest: string; handlers: string[]}
  server?: {handlers: string[]; schedules?: unknown[]}
  routing?: {signals?: "phone" | "server"; utterance?: "phone" | "server" | "phone_then_server"}
  tools?: Array<{name: string; runtime: "phone" | "server"; timeout_ms?: number}>
  timers?: {max_active?: number}
  network_allow?: string[]
  secrets?: Array<{name: string; description?: string}>
  limits?: {handler_ms?: number; memory_mb?: number; events_per_min?: number}
}

/** `PUT B/mount` → `code` (§5.1). `user_ref` is optional: the phone derives it when the Hub omits it. */
export type MountCode = {
  mount_id: string
  installation: string
  timers: TimerView[]
  pending_lifecycle: string[]
  server: boolean
  limits: {handler_ms: number; tool_ms: number; memory_mb: number; events_per_min: number}
  health: string
  user_ref?: string
}

export type HubMethod = "GET" | "POST" | "PUT" | "DELETE"
/** The authenticated phone transport (`PhoneExperienceHost.request`): the device token never reaches an App. */
export type HubRequest = (path: string, method: HubMethod, body?: unknown, options?: {signal?: AbortSignal; timeoutMs?: number}) => Promise<unknown>

/** Synchronous key-value persistence (MMKV on the phone). */
export interface Kv {
  get<T = unknown>(key: string): T | undefined
  set(key: string, value: unknown): void
  delete(key: string): void
}
export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}
export type LogEntry = {
  at_ms: number
  level: "debug" | "info" | "warn" | "error"
  kind: "console" | "uncaught" | "event.failed" | "timeout" | "quota" | "crash" | "api"
  msg: string
  fields?: Json
  event_id?: string
  runtime: "phone"
}

export const PERCEPTION_ROOT = "/api/v1/phone/perception"
export const codeBase = (slug: string) => `${PERCEPTION_ROOT}/experiences/${encodeURIComponent(slug)}`
export const DEFAULT_LIMITS = {handler_ms: 2000, lifecycle_ms: 10_000, tool_ms: 3000, tool_max_ms: 5000, events_per_min: 120} as const
export const ID_PATTERN = /^[A-Za-z0-9_.:/-]{1,80}$/
export const STORE_KEY_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/
