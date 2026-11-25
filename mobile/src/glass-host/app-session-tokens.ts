/**
 * 小程序的登录令牌，AIOS 宿主版。
 *
 * 引擎在小程序连上时向 `localAppAuth.issue()` 要一张令牌。原来的实现只发一张
 * 本机随机串，只够 WebView 和宿主之间互认，后端不认。这里在那基础上：
 *
 *   1. 先照旧发一张本机占位令牌（很短命，引擎很快会回来续）；
 *   2. 同时拿 Hub 的登录令牌去后端换一张「只给这个包用」的 App 令牌
 *      （POST /api/v1/phone/auth/app-token）；
 *   3. 换到了，下一次 issue() 就发这张，小程序用 session.auth.fetch 访问
 *      自己的后端（灵感、笔记、学语言……）就通了。
 *
 * 没登录、假数据源、后端不通：一直发占位令牌，小程序的后端调用会 401，
 * 别的功能不受影响。换令牌的失败每 30 秒最多重试一次。
 */
import type {MiniappAuthToken} from "../../modules/engine/src/runtime/config"
import {LocalAppSessionTokens} from "../../modules/engine/src/services/LocalAppSessionTokens"

/** 占位令牌的寿命：短到引擎会很快回来续，长到不至于每秒都来。 */
export const PLACEHOLDER_TTL_MS = 45_000
const RETRY_AFTER_MS = 30_000
const REUSE_MARGIN_MS = 5 * 60_000

type Exchanged = {token: string; expiresAt: number; userId: string}
export type HubAppTokenPorts = {
  /** 当前登录：没登录返回 undefined。 */
  hubToken: () => string | undefined
  /** 后端地址（和 Hub 用的同一个）；假数据源时返回 undefined。 */
  baseUrl: () => string | undefined
  deviceId: () => string
  fetch?: (...args: Parameters<typeof fetch>) => Promise<Response>
  now?: () => number
  random: () => string
}

export class HubAppSessionTokens extends LocalAppSessionTokens {
  private readonly exchanged = new Map<string, Exchanged>()
  private readonly sessions = new Map<string, object>()
  private readonly inflight = new Map<string, Promise<void>>()
  private readonly lastAttempt = new Map<string, number>()
  private readonly clock: () => number
  private readonly http: (...args: Parameters<typeof fetch>) => Promise<Response>

  constructor(private readonly ports: HubAppTokenPorts) {
    super(ports.random, ports.now ?? Date.now, PLACEHOLDER_TTL_MS)
    this.clock = ports.now ?? Date.now
    this.http = ports.fetch ?? fetch
  }

  override issue(packageName: string, session: object, userId: string): MiniappAuthToken {
    this.sessions.set(packageName, session)
    const ready = this.exchanged.get(packageName)
    if (ready && ready.expiresAt > this.clock()) {
      if (ready.expiresAt - this.clock() <= REUSE_MARGIN_MS) void this.exchange(packageName)
      return {
        mentraUserId: userId, userId: ready.userId, packageName, issuer: "aios-local-host",
        token: ready.token, expiresAt: ready.expiresAt,
      }
    }
    void this.exchange(packageName)
    return super.issue(packageName, session, userId)
  }

  override validate(token: string, packageName: string, session: object): boolean {
    const ready = this.exchanged.get(packageName)
    if (ready && ready.token === token && this.sessions.get(packageName) === session && ready.expiresAt > this.clock()) return true
    return super.validate(token, packageName, session)
  }

  override revoke(packageName: string): void {
    super.revoke(packageName)
    this.sessions.delete(packageName)
  }

  /** 登出时叫一下：后端已经作废了，这里也别再发。 */
  forget(): void {
    this.exchanged.clear()
    this.lastAttempt.clear()
  }

  /** 已经换到的令牌（给调试页看，不含令牌本身）。 */
  status(): Array<{packageName: string; expiresAt: number}> {
    return [...this.exchanged.entries()].map(([packageName, value]) => ({packageName, expiresAt: value.expiresAt}))
  }

  exchange(packageName: string): Promise<void> {
    const running = this.inflight.get(packageName)
    if (running) return running
    const now = this.clock()
    if (now - (this.lastAttempt.get(packageName) ?? -Infinity) < RETRY_AFTER_MS) return Promise.resolve()
    const hub = this.ports.hubToken()
    const base = this.ports.baseUrl()
    if (!hub || !base) return Promise.resolve()
    this.lastAttempt.set(packageName, now)
    const task = (async () => {
      const response = await this.http(`${base.replace(/\/+$/, "")}/api/v1/phone/auth/app-token`, {
        method: "POST",
        headers: {"Content-Type": "application/json", Authorization: `Bearer ${hub}`},
        body: JSON.stringify({package_name: packageName, device_id: this.ports.deviceId()}),
      })
      if (!response.ok) throw new Error(`app-token ${response.status}`)
      const body = (await response.json()) as {token?: string; expires_at?: number; user_id?: string}
      if (typeof body.token !== "string" || typeof body.expires_at !== "number" || typeof body.user_id !== "string") {
        throw new Error("app-token: bad reply")
      }
      if (this.ports.hubToken() === hub) {
        this.exchanged.set(packageName, {token: body.token, expiresAt: body.expires_at * 1000, userId: body.user_id})
      }
    })()
      .catch((error) => {
        console.warn(`AIOS apps: 换 ${packageName} 的令牌失败：${(error as Error)?.message ?? error}`)
      })
      .finally(() => {
        this.inflight.delete(packageName)
      })
    this.inflight.set(packageName, task)
    return task
  }
}
