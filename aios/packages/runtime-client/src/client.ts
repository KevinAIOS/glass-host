import {defaultRuntimeTimers, type RuntimeTimers} from "./types.js";
import {RuntimeClientError, UnsupportedCapabilityError} from './errors.js';
import {RuntimeSessionStream} from './stream.js';
import {CAPABILITY_NAMES} from './types.js';
import type {ActivityView, CapabilityName, CapabilityReport, ConversationMessage, ExperienceConfig, ExperienceProduct, FetchTransport, InstallationResult, JsonObject, RunSubmit, RunView, RuntimeCapabilities, RuntimeClientOptions, RuntimeEvent, SessionIdentity, SessionView, StreamOptions} from './types.js';
const id = (value: string) => encodeURIComponent(value);

export class RuntimeClient {
  private readonly timers: RuntimeTimers;
  private readonly baseUrl: string;
  private readonly fetcher: FetchTransport;
  private report?: CapabilityReport;
  readonly requestTimeoutMs: number;
  constructor(private readonly options: RuntimeClientOptions) {
    this.timers = options.timers ?? defaultRuntimeTimers;
    const url = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new RuntimeClientError('INVALID_BASE_URL', 'baseUrl must be an HTTP(S) URL without credentials, query or fragment');
    }
    this.baseUrl = url.toString().replace(/\/$/, '');
    const fetcher = options.fetch ?? globalThis.fetch;
    if (!fetcher) throw new RuntimeClientError('TRANSPORT_UNAVAILABLE', 'Inject a fetch transport');
    this.fetcher = fetcher as FetchTransport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    if (!(this.requestTimeoutMs > 0)) throw new RuntimeClientError('INVALID_TIMEOUT', 'requestTimeoutMs must be positive');
  }
  private async headers() {
    const token = typeof this.options.token === 'function' ? await this.options.token() : this.options.token;
    return token ? {Authorization: `Bearer ${token}`} : {} as Record<string, string>;
  }
  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {Accept: 'application/json', ...await this.headers()};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const mutating = method !== 'GET';
    let timer: unknown | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.fetcher(`${this.baseUrl}${path}`, {method, headers, ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: controller.signal});
          const raw = await response.text();
          let data: unknown;
          try {data = raw ? JSON.parse(raw) : undefined} catch {
            if (response.ok) throw new RuntimeClientError('INVALID_RESPONSE', 'Runtime returned invalid JSON', {status: response.status, outcomeUnknown: mutating});
            data = {detail: raw};
          }
          if (!response.ok) {
            const object = data && typeof data === 'object' ? data as JsonObject : {};
            const detail = object.detail ?? object.error ?? data;
            const error = detail && typeof detail === 'object' ? detail as JsonObject : {};
            const message = typeof detail === 'string' ? detail : typeof error.message === 'string' ? error.message : `Runtime HTTP ${response.status}`;
            throw new RuntimeClientError(typeof error.code === 'string' ? error.code : 'HTTP_ERROR', message, {status: response.status, detail, retryable: error.retryable === true, outcomeUnknown: mutating && response.status >= 500});
          }
          return data as T;
        })(),
        new Promise<never>((_, reject) => {timer = this.timers.setTimeout(() => {
          reject(new RuntimeClientError('REQUEST_TIMEOUT', 'Runtime request timed out; inspect server state before resubmitting', {outcomeUnknown: mutating}));
          controller.abort();
        }, this.requestTimeoutMs)}),
      ]);
    } catch (error) {
      if (error instanceof RuntimeClientError) throw error;
      throw new RuntimeClientError('TRANSPORT_ERROR', 'Runtime request failed; inspect server state before resubmitting', {outcomeUnknown: mutating});
    } finally {if (timer !== undefined) this.timers.clearTimeout(timer)}
  }
  readonly sessions = {
    list: () => this.request<SessionIdentity[]>('GET', '/api/v1/sessions'),
    create: (command: {title?: string} = {}) => this.request<SessionIdentity>('POST', '/api/v1/sessions', command),
    get: (sessionId: string) => this.request<SessionView>('GET', `/api/v1/sessions/${id(sessionId)}`),
    history: (sessionId: string) => this.request<ConversationMessage[]>('GET', `/api/v1/sessions/${id(sessionId)}/history`),
    events: (sessionId: string, afterSequence = 0) => this.request<RuntimeEvent[]>('GET', `/api/v1/sessions/${id(sessionId)}/events?after_sequence=${cursor(afterSequence)}`),
    update: (sessionId: string, command: {title?: string; group_id?: string | null}) => this.request<SessionIdentity>('PATCH', `/api/v1/sessions/${id(sessionId)}`, command),
    delete: (sessionId: string) => this.request<void>('DELETE', `/api/v1/sessions/${id(sessionId)}`),
    workingState: (sessionId: string) => this.request<JsonObject | null>('GET', `/api/v1/sessions/${id(sessionId)}/working-state`),
  };
  readonly runs = {
    submit: (sessionId: string, command: RunSubmit) => this.request<RunView>('POST', `/api/v1/sessions/${id(sessionId)}/runs`, command),
    get: (runId: string) => this.request<RunView>('GET', `/api/v1/runs/${id(runId)}`),
    cancel: (runId: string) => this.request<{cancelled: boolean; run: RunView}>('POST', `/api/v1/runs/${id(runId)}/cancel`),
    events: (runId: string, afterSequence = 0) => this.request<RuntimeEvent[]>('GET', `/api/v1/runs/${id(runId)}/events?after_sequence=${cursor(afterSequence)}`),
  };
  readonly activities = {get: (activityId: string) => this.request<ActivityView>('GET', `/api/v1/activities/${id(activityId)}`)};
  readonly experiences = {
    catalog: async (query = '') => (await this.request<{products: ExperienceProduct[]}>('GET', `/api/v1/platform/catalog?kind=experience&query=${id(query)}`)).products,
    installed: async () => (await this.request<{products: Array<ExperienceProduct | JsonObject>}>('GET', '/api/v1/platform/library')).products.filter((p): p is ExperienceProduct => p.kind === 'experience' && p.installed === true),
    config: (productId: string) => this.request<ExperienceConfig>('GET', `/api/v1/platform/products/${id(productId)}/experience-config`),
    install: (productId: string, enabled = true) => this.request<InstallationResult>('POST', `/api/v1/platform/products/${id(productId)}/install`, {enabled}),
    setEnabled: (productId: string, enabled: boolean) => this.request<InstallationResult>('PATCH', `/api/v1/platform/products/${id(productId)}/installation`, {enabled}),
    checkUpdate: (productId: string) => this.request<JsonObject>('POST', `/api/v1/platform/products/${id(productId)}/check-update`),
    uninstall: (productId: string) => this.request<{removed: boolean}>('DELETE', `/api/v1/platform/products/${id(productId)}/installation`),
    delegation: async () => {await this.requireCapability('experience_delegation'); return this.request<{experiences: DelegatedExperience[]}>('GET', '/api/v1/glass/experiences')},
    setDelegation: async (productId: string, command: {digest: string; enabled: boolean; authorization_source: 'phone'}) => {await this.requireCapability('experience_delegation'); return this.request<JsonObject>('PUT', `/api/v1/glass/experiences/${id(productId)}/delegation`, command)},
    operation: async (requestId: string) => {await this.requireCapability('idempotent_activity_start'); return this.request<JsonObject>('GET', `/api/v1/glass/operations/${id(requestId)}`)},
  };
  readonly providers = {list: () => this.request<JsonObject[]>('GET', '/api/v1/provider-profiles')};
  readonly approvals = {
    mcpInputs: () => this.request<JsonObject[]>('GET', '/api/v1/mcp/input-requests'),
    respondMcpInput: (requestId: string, responses: JsonObject) => this.request<JsonObject>('POST', `/api/v1/mcp/input-requests/${id(requestId)}/respond`, {responses}),
  };
  async capabilities(options: {refresh?: boolean} = {}): Promise<CapabilityReport> {
    if (this.report && !options.refresh) return this.report;
    try {
      const value = await this.request<RuntimeCapabilities>('GET', '/api/v1/capabilities');
      if (!value || value.schema_version !== 'aios2.capabilities/v1' || value.contract_version !== 'd21.v1' || !value.extensions || !CAPABILITY_NAMES.every(name => typeof value.extensions[name] === 'boolean') || !Number.isInteger(value.agent_model_slots) || value.agent_model_slots < 1) {
        return this.report = {mode: 'compatibility', reason: 'contract_version_unsupported', capabilities: null, unsupported: CAPABILITY_NAMES};
      }
      return this.report = {mode: 'supported', capabilities: value};
    } catch (error) {
      if (!(error instanceof RuntimeClientError) || ![404, 405, 501].includes(error.status ?? 0)) throw error;
      return this.report = {mode: 'compatibility', reason: 'capability_endpoint_missing', capabilities: null, unsupported: CAPABILITY_NAMES};
    }
  }
  async requireCapability(name: CapabilityName) {
    const report = await this.capabilities();
    if (report.mode !== 'supported' || !report.capabilities.extensions[name]) throw new UnsupportedCapabilityError(name);
  }
  async connect(sessionId: string, options: StreamOptions = {}): Promise<RuntimeSessionStream> {
    cursor(options.afterSequence ?? 0);
    const headers = await this.headers();
    const url = `${this.baseUrl.replace(/^http/, 'ws')}/api/v1/sessions/${id(sessionId)}/stream`;
    const factory = this.options.socketFactory ?? ((context) => {
      if (context.headers.Authorization) throw new RuntimeClientError('SOCKET_AUTH_REQUIRED', 'Inject a socketFactory using authorization headers or a single-use Gateway ticket; tokens are never added to URLs');
      if (!globalThis.WebSocket) throw new RuntimeClientError('TRANSPORT_UNAVAILABLE', 'Inject a WebSocket factory');
      return new globalThis.WebSocket(context.url);
    });
    const socket = await factory({url, sessionId, headers});
    const stream = new RuntimeSessionStream(sessionId, socket, options, this.requestTimeoutMs, name => this.requireCapability(name), this.timers);
    await stream.ready();
    return stream;
  }
}
export interface DelegatedExperience extends JsonObject {product_id: string; name: string; summary: string; mode: 'realtime' | 'guardian'; version: string; digest: string; launch_config: ExperienceConfig; delegation_contract: boolean; delegation_granted: boolean; startable: boolean; unavailable_reason: string | null}
function cursor(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RuntimeClientError('INVALID_CURSOR', 'afterSequence must be a non-negative integer');
  return value;
}
