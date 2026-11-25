/**
 * 登录 — the client half.
 *
 * The phone asks the backend for an SMS code, then uses its returned session
 * token for later requests. The backend chooses the configured SMS provider.
 *
 * In fake mode (no backend configured) the same two calls answer locally, so
 * the screens work from the design data alone.
 */
import {createMMKV} from "react-native-mmkv"

import {ApiError} from "./api"
import {lanFetch} from "./lan-fetch"
import {hubSource, setHubToken} from "./source"
import {localIdentity, setLocalMiniappAccount} from "../local-service-bridge"

export type Session = {token: string; userId: string; phone: string}

/** 11 digits starting with 1 (mainland mobile numbers). */
export const isPhoneNumber = (value: string) => /^1\d{10}$/.test(value)
export const isCode = (value: string) => /^\d{6}$/.test(value)
/** 13812345678 → 138 **** 5678 */
export const maskPhone = (value: string) => `${value.slice(0, 3)} **** ${value.slice(7)}`

// Staying signed in across restarts. The token is a credential, so it lives in
// its own store and is the only thing kept — never the code, never the number
// beyond what the account already holds.
const store = createMMKV({id: "aios.glass.account"})
const KEY = "session.v1"
const NAME_KEY = "call-name.v1"

let session: Session | null = null
export const currentSession = () => session
const sessionListeners = new Set<(session: Session | null) => void>()
/** 登录、登出、换号时叫一声。给需要跟着人走的东西（小程序令牌）用。 */
export function onSessionChange(listener: (session: Session | null) => void) {
  sessionListeners.add(listener)
  return () => {
    sessionListeners.delete(listener)
  }
}

/**
 * 称呼, as last read from the backend: the avatar shows the right letter on a
 * cold start instead of flashing the empty face. The backend stays the truth.
 */
export function rememberedCallName(): string | null {
  try {
    const owner = (session ?? restoreSession())?.userId
    const raw = store.getString(NAME_KEY)
    if (!owner || !raw) return null
    const saved = JSON.parse(raw) as {userId?: string; name?: string}
    return saved.userId === owner && typeof saved.name === "string" && saved.name ? saved.name : null
  } catch {
    return null
  }
}
export function rememberCallName(name: string | null) {
  try {
    if (name && session?.userId) store.set(NAME_KEY, JSON.stringify({userId: session.userId, name}))
    else store.remove(NAME_KEY)
  } catch {
    // Not kept: the avatar fills in once /auth/me answers.
  }
}

function remember(next: Session | null) {
  const changed = (session?.userId ?? null) !== (next?.userId ?? null) || (session?.token ?? null) !== (next?.token ?? null)
  if ((session?.userId ?? null) !== (next?.userId ?? null) && session) {
    try {
      store.remove(NAME_KEY) // another person, or nobody: their 称呼 does not stay on this phone
    } catch {}
  }
  session = next
  setLocalMiniappAccount(next?.userId ?? null)
  if (changed) for (const listener of sessionListeners) listener(next)
  try {
    if (next && next.token) store.set(KEY, JSON.stringify(next))
    else store.remove(KEY)
  } catch {
    // A phone that cannot write this stays signed in for this run only.
  }
  setHubToken(() => session?.token || undefined)
}

/**
 * Read back the signed-in account at startup. Returns null when nobody is
 * signed in, which is what sends the app to 登录.
 */
export function restoreSession(): Session | null {
  if (session) return session
  try {
    const raw = store.getString(KEY)
    if (!raw) return null
    const saved = JSON.parse(raw) as Session
    if (!saved?.token || !saved?.userId) return null
    remember(saved)
    return saved
  } catch {
    return null
  }
}

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const source = hubSource()
  if (source.config.kind !== "http") throw new ApiError("没有连后端", "offline")
  const base = source.config.baseUrl.replace(/\/$/, "")
  let response: Response
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 12_000)
  try {
    response = await lanFetch(`${base}/api/v1/phone/auth${path}`, {
      method: "POST",
      signal: abort.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(token ? {Authorization: `Bearer ${token}`} : {}),
      },
      body: JSON.stringify(body),
    })
  } catch {
    throw new ApiError(abort.signal.aborted ? "连不上后端（12 秒没响应）。开着 VPN 的话先关掉" : "连不上网", "offline")
  } finally {
    clearTimeout(timer)
  }
  const payload = (await response.json().catch(() => ({}))) as {error?: {message?: string}} & T
  if (!response.ok) throw new ApiError(payload.error?.message ?? "没有成功，再试一次", "server", response.status)
  return payload
}

/** Ask for a code. Returns how many seconds before it can be asked for again. */
export async function requestCode(phone: string): Promise<number> {
  if (!isPhoneNumber(phone)) throw new ApiError("输入 11 位手机号", "invalid")
  if (hubSource().config.kind !== "http") return 60
  const {resend_after_seconds} = await post<{resend_after_seconds: number}>("/code", {phone})
  return resend_after_seconds ?? 60
}

/** Sign in. The token is handed to the data source, so every later call carries it. */
export async function signIn(phone: string, code: string): Promise<Session> {
  if (!isCode(code)) throw new ApiError("输入短信里的 6 位数字", "invalid")
  if (hubSource().config.kind !== "http") {
    // Fake mode: the design data has no accounts. 000000 is the one code that
    // fails, so the error path stays reachable while trying the screens.
    await new Promise((r) => setTimeout(r, 600))
    if (code === "000000") throw new ApiError("验证码不对", "invalid")
    remember({token: "", userId: "local", phone})
    return session!
  }
  const result = await post<{token: string; user: {user_id: string; phone: string}}>("/sign-in", {
    phone, code, device_id: localIdentity.get(),
  })
  remember({token: result.token, userId: result.user.user_id, phone: result.user.phone})
  return session!
}

export async function signOut(): Promise<void> {
  const token = session?.token
  remember(null)
  if (!token || hubSource().config.kind !== "http") return
  try {
    await post("/sign-out", {}, token)
  } catch {
    // Signing out locally is what matters; the token expires on its own.
  }
}
