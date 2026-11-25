import {
  validateNeed,
  validateResult,
  validateScopes,
  dataId,
  type DataIdentity,
  type DataNeed,
  type DataProvider,
  type DataQuery,
  type DataResult,
  type DataScope,
} from "../../../aios/packages/glass-contract/src/app-data"
export type DataConsent = {identity: DataIdentity; need: DataNeed; scopes: DataScope[]; destination: string}
export type DataReply = {id: string; value?: unknown; error?: string}
const allowedErrors = new Set([
  "data_service_unavailable",
  "permission_denied",
  "permission_revoked",
  "invalid_data_need",
  "invalid_data_schema",
  "invalid_data_scopes",
  "invalid_data_result",
  "source_not_authorized",
  "data_timeout",
  "cancelled",
  "session_closed",
])
function notifyProvider(work: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  void work(controller.signal).catch(() => {}).finally(() => clearTimeout(timer))
}
/** One broker per authenticated Host UI session. The app can never choose its principal or grants. */
export class AppDataBroker {
  private pending = new Map<string, AbortController>()
  private results = new Map<string, {query: DataQuery; result: DataResult}>()
  private seen = new Set<string>()
  private queries = new Map<string, {query: DataQuery; provider: DataProvider}>()
  private closed = false
  constructor(
    private options: {
      identity: DataIdentity
      provider?: DataProvider | (() => DataProvider | undefined)
      declared: boolean
      current(): Promise<boolean>
      consent(request: DataConsent, signal: AbortSignal): Promise<string[] | null>
      deliver(reply: DataReply): void
      timeoutMs?: number
    },
  ) {}
  revoke() {
    const provider = typeof this.options.provider === "function" ? this.options.provider() : this.options.provider
    // Local invalidation is immediate; the independent server also revokes its grant generation.
    if (provider?.revoke) notifyProvider(signal => provider.revoke!(this.options.identity, signal))
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
    this.results.clear()
    this.queries.clear()
    this.options.deliver({id: "revoked", error: "permission_revoked"})
  }
  close() {
    this.closed = true
    this.revoke()
  }
  async route(raw: string): Promise<boolean> {
    let m: {type?: string; id?: string; operation?: string; payload?: any}
    try {
      m = JSON.parse(raw)
    } catch {
      return false
    }
    if (m?.type !== "aios-data-v1") return false
    const id = m.id
    if (!dataId(id) || raw.length > 32000 || this.closed) return true
    if (m.operation === "cancel") {
      const submitted = this.queries.get(id)
      if (submitted?.provider.cancel) notifyProvider(signal => submitted.provider.cancel!(submitted.query, signal))
      this.pending.get(id)?.abort()
      this.pending.delete(id)
      this.results.delete(id)
      this.queries.delete(id)
      return true
    }
    if (m.operation === "revoke") {
      this.revoke()
      return true
    }
    if (this.seen.has(id)) return true
    if (this.pending.size >= 1 || this.seen.size >= 10000) {
      this.options.deliver({id, error: "request_limit"})
      return true
    }
    this.seen.add(id)
    const controller = new AbortController(),
      {signal} = controller
    this.pending.set(id, controller)
    const assert = async () => {
      if (this.closed || signal.aborted || this.pending.get(id) !== controller || !(await this.options.current()))
        throw new Error("session_closed")
      if (signal.aborted) throw new Error("session_closed")
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        reject(new Error("data_timeout"))
        controller.abort()
      }, this.options.timeoutMs ?? 110_000)
      signal.addEventListener("abort", () => reject(new Error("cancelled")), {once: true})
    })
    try {
      const work = async () => {
        await assert()
        if (!this.options.declared) throw new Error("permission_denied")
        const provider = typeof this.options.provider === "function" ? this.options.provider() : this.options.provider
        if (!provider) throw new Error("data_service_unavailable")
        if (m.operation === "query") {
          const need = validateNeed(m.payload)
          const scopes = validateScopes(await provider.scopes(this.options.identity, signal))
          await assert()
          const selected = await this.options.consent(
            {identity: this.options.identity, need, scopes, destination: provider.destination},
            signal,
          )
          await assert()
          if (!selected?.length || selected.some((s) => !scopes.some((v) => v.id === s)))
            throw new Error("permission_denied")
          const query: DataQuery = {
            requestId: id,
            identity: {...this.options.identity},
            scopes: [...new Set(selected)],
            need,
          }
          this.queries.set(id, {query, provider})
          if (provider.grant) await provider.grant(query, signal)
          await assert()
          const value = await provider.query(query, signal)
          await assert()
          const result = validateResult(value, query)
          if (this.results.size >= 8) this.results.delete(this.results.keys().next().value!)
          this.results.set(id, {query, result})
          return result
        }
        if (m.operation === "source") {
          const saved = this.results.get(m.payload?.requestId)
          const source = saved?.result.sources.find((s) => s.id === m.payload?.sourceId)
          if (!saved || !source) throw new Error("source_not_authorized")
          const value = (await provider.source({query: saved.query, source}, signal)) as {
            requestId?: unknown
            sourceId?: unknown
            text?: unknown
          }
          await assert()
          if (
            this.results.get(saved.query.requestId) !== saved ||
            value?.requestId !== saved.query.requestId ||
            value.sourceId !== source.id ||
            typeof value.text !== "string" ||
            value.text.length > 20000 ||
            Object.keys(value).some((k) => !["requestId", "sourceId", "text"].includes(k))
          )
            throw new Error("invalid_data_result")
          return value
        }
        throw new Error("invalid_data_need")
      }
      const value = await Promise.race([work(), deadline])
      await assert()
      this.options.deliver({id, value})
    } catch (e) {
      // Cancel/revoke/close deliberately suppress late deliveries. Timeout is a terminal reply.
      if (!this.closed && this.pending.get(id) === controller) {
        const message = e instanceof Error ? e.message : "data_request_failed"
        this.options.deliver({id, error: allowedErrors.has(message) ? message : "data_request_failed"})
      }
    } finally {
      clearTimeout(timeout)
      if (this.pending.get(id) === controller) this.pending.delete(id)
    }
    return true
  }
}
