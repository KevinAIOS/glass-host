import {Buffer} from "buffer"
import {boundedBody, serviceAddress} from "../../../aios/packages/glass-contract/src/catalog-client"
import {
  validateScopes,
  type DataProvider,
  type DataIdentity,
  type DataQuery,
  type DataSource,
} from "../../../aios/packages/glass-contract/src/app-data"
/** External connector protocol. AIOS2 implementation/authentication is supplied in D21. */
export class HttpDataProvider implements DataProvider {
  readonly destination: string
  constructor(address: string, private token: string, private transport: typeof fetch = fetch) {
    this.destination = serviceAddress(address)
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error("invalid_connector_credential")
  }
  private async call(path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const r = await this.transport(this.destination + path, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {"Content-Type": "application/json", "Authorization": `Bearer ${this.token}`},
      body: JSON.stringify(body),
    })
    if (r.redirected || !r.ok || (r.url && new URL(r.url).origin !== this.destination))
      throw new Error("data_request_failed")
    return JSON.parse(Buffer.from(await boundedBody(r, 2_000_000)).toString("utf8"))
  }
  async scopes(identity: DataIdentity, signal: AbortSignal) {
    return validateScopes(await this.call("/v1/data/scopes", {identity}, signal))
  }
  async grant(query: DataQuery, signal: AbortSignal) {
    await this.call("/v1/data/grants", {query}, signal)
  }
  async revoke(identity: DataIdentity, signal: AbortSignal) {
    await this.call("/v1/data/revoke", {identity}, signal)
  }
  async cancel(query: DataQuery, signal: AbortSignal) {
    await this.call("/v1/data/cancel", {query}, signal)
  }
  query(request: DataQuery, signal: AbortSignal) {
    return this.call("/v1/data/query", request, signal)
  }
  source(request: {query: DataQuery; source: DataSource}, signal: AbortSignal) {
    return this.call("/v1/data/source", request, signal)
  }
}
