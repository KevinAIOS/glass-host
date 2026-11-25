export type AccountStatus = {
  configured: boolean
  status: "signed_out" | "code_sent" | "signed_in"
  email?: string
  userId?: string
  expiresAt?: number
  retryAfter?: number
}
export type AccountHandoff = {url: string; expiresAt: number}
export type AccountOperation = "load" | "otp" | "verify" | "logout" | "handoff"
export type AccountState = {account: AccountStatus | null; handoff: AccountHandoff | null; busy: AccountOperation | null; error: string | null}
const codes = new Set([
  "account_not_configured", "account_sign_in_required", "account_email_invalid", "account_code_invalid",
  "account_code_expired", "account_rate_limited", "account_auth_unavailable", "account_challenge_required",
  "account_request_superseded", "account_captcha_required", "invalid_account_request", "account_handoff_expired",
])
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
function status(value: unknown): AccountStatus {
  const data = record(value)
  if (typeof data.configured !== "boolean" || !["signed_out", "code_sent", "signed_in"].includes(String(data.status)))
    throw new Error("account_auth_unavailable")
  return {
    configured: data.configured, status: data.status as AccountStatus["status"],
    ...(typeof data.email === "string" ? {email: data.email} : {}),
    ...(typeof data.userId === "string" ? {userId: data.userId} : {}),
    ...(typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt) ? {expiresAt: data.expiresAt} : {}),
    ...(typeof data.retryAfter === "number" && Number.isFinite(data.retryAfter) ? {retryAfter: data.retryAfter} : {}),
  }
}
/** No account tokens, OTPs or email drafts are persisted in the Host. */
export class RuntimeAccountController {
  private state: AccountState = {account: null, handoff: null, busy: null, error: null}
  private listeners = new Set<() => void>()
  private epoch = 0
  private abort?: AbortController
  constructor(
    private credentials: {baseUrl: string; token: string},
    private transport: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {this.listeners.add(listener); return () => {this.listeners.delete(listener)}}
  private update(value: Partial<AccountState>) {
    this.state = {...this.state, ...value}
    for (const listener of this.listeners) listener()
  }
  load() {return this.request("load")}
  createHandoff() {return this.request("handoff", {})}
  sendCode(email: string) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      this.update({error: "account_email_invalid"}); return Promise.resolve(null)
    }
    if ((this.state.account?.retryAfter ?? 0) > this.now()) {
      this.update({error: "account_rate_limited"}); return Promise.resolve(null)
    }
    return this.request("otp", {email: email.trim()})
  }
  verify(email: string, code: string) {
    if (!/^\d{6,10}$/.test(code.trim())) {
      this.update({error: "account_code_invalid"}); return Promise.resolve(null)
    }
    return this.request("verify", {email: email.trim(), code: code.trim()})
  }
  logout() {return this.request("logout", {})}
  dispose() {this.epoch++; this.abort?.abort(); this.listeners.clear()}
  private request(operation: "handoff", body: unknown): Promise<AccountHandoff | null>
  private request(operation: Exclude<AccountOperation, "handoff">, body?: unknown): Promise<AccountStatus | null>
  private async request(operation: AccountOperation, body?: unknown): Promise<AccountStatus | AccountHandoff | null> {
    // User logout/new operations supersede late verification or status replies.
    const epoch = ++this.epoch
    this.abort?.abort()
    const abort = new AbortController()
    this.abort = abort
    const timer = setTimeout(() => abort.abort(), 20_000)
    this.update({busy: operation, error: null, ...(operation === "handoff" ? {handoff: null} : {})})
    try {
      const response = await this.transport(`${this.credentials.baseUrl.replace(/\/$/, "")}/v1/connector/account${operation === "load" ? "" : `/${operation}`}`, {
        method: operation === "load" ? "GET" : "POST",
        headers: {Authorization: `Bearer ${this.credentials.token}`, Accept: "application/json", ...(body === undefined ? {} : {"Content-Type": "application/json"})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: abort.signal,
      })
      const data: unknown = await response.json()
      if (epoch !== this.epoch) return null
      if (!response.ok) {
        const detail = record(data).error ?? record(data).detail ?? record(data).code
        const code = typeof detail === "string" ? detail : record(detail).code
        throw new Error(typeof code === "string" && codes.has(code) ? code : "account_auth_unavailable")
      }
      if (operation === "handoff") {
        const value = record(data)
        if (typeof value.url !== "string" || !/^http:\/\/127\.0\.0\.1:5173\/glass-account-connect\.html#nonce=[A-Za-z0-9_-]{43}$/.test(value.url) ||
          typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt) || value.expiresAt <= this.now())
          throw new Error("account_handoff_expired")
        const handoff = {url: value.url, expiresAt: value.expiresAt}
        this.update({handoff})
        return handoff
      }
      const account = status(data)
      this.update({account, ...(account.status === "signed_in" || operation === "logout" ? {handoff: null} : {})})
      return account
    } catch (error) {
      if (epoch === this.epoch) this.update({error: error instanceof Error && codes.has(error.message) ? error.message : "account_auth_unavailable"})
      return null
    } finally {
      clearTimeout(timer)
      if (epoch === this.epoch) this.update({busy: null})
    }
  }
}
