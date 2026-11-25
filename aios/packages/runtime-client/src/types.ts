/** Wire types deliberately retain Runtime-owned identifiers and snake_case fields. */
export type JsonObject = {[key: string]: unknown};
export type PermissionMode = 'request_approval' | 'auto_review' | 'full_access';
export interface SessionIdentity {
  session_id: string; created_at: string; title: string; title_source: string;
  title_version: number; group_id: string | null; status: 'open' | 'closed'; permission_mode: PermissionMode;
}
export interface TextPart {type: 'text'; text: string}
export interface ImagePart {type: 'image'; media_type: ImageMediaType; payload_ref: string; media_time_ms?: number | null; sha256?: string | null}
export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp';
export type ContentPart = TextPart | ImagePart;
export interface ConversationMessage {message_id: string; session_id: string; run_id: string; role: 'user' | 'assistant'; content_parts: ContentPart[]; created_at: string}
export interface RunSubmit {
  schema_version?: 'aios2.run.submit/v1alpha1'; client_message_id: string; text: string;
  content_parts?: ContentPart[]; allowed_tool_ids?: string[] | null; skill_names?: string[];
  budget?: {max_steps?: number; max_model_turns?: number; max_tool_calls?: number; deadline_ms?: number | null};
  provider_profile_id?: string | null;
}
export type RunStatus = 'created' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export interface RunView {run_id: string; session_id: string; status: RunStatus; text: string; media_time_ms: number | null; final_content: string | null; failure_code: string | null; model_turns: number; tool_calls: number; terminal_commits: number; provider_profile_id: string | null}
export interface SessionView extends SessionIdentity {runs: RunView[]}
export interface RuntimeEvent {
  schema_version: string; sequence: number; event_id: string; event_type: string;
  occurred_at: string; session_id: string; activity_id?: string | null; run_id?: string | null;
  step_id?: string | null; invocation_id?: string | null; correlation_id: string;
  visibility: 'public' | 'developer' | 'internal'; public_payload: JsonObject;
  refs?: Array<{ref_kind: string; ref_id: string; content_digest?: string | null}>;
}
export interface EventDelivery {replayed: boolean}
/** The interrupt gate's verdict (contracts/interrupt/v1alpha OutputResult), attached to the output event by the Runtime. */
export interface OutputInterrupt {
  outcome: 'played' | 'display_only' | 'suppressed';
  reason?: 'user_rule' | 'block_list' | 'realtime_in_front' | 'someone_else_speaking' | 'glasses_disconnected' | 'voice_delivered' | 'no_display';
  /** The glasses had no display and the developer and the user allowed this instead. */
  fallback?: 'voice' | 'phone_notification';
  rule_id?: string; output_ref?: string; at?: number;
}
export interface FormalOutput {
  output_id: string; event_id: string; sequence: number; session_id: string;
  activity_id: string | null; run_id: string | null;
  phase: 'started' | 'delta' | 'completed' | 'cancelled' | 'failed';
  delivery_kind: 'direct_response' | 'notification' | 'unknown';
  text: string; replayed: boolean; delta_sequence?: number;
  /** When the Runtime recorded this output event (ISO time); lets a late first attach tell new from old. */
  occurred_at?: string;
  /** Absent when the gate did not see this output; `display_only` means show it, never speak it. */
  interrupt?: OutputInterrupt;
}
export interface ObservationPolicy {
  schema_version?: 'aios2.observation_policy/v2'; policy_id: string; version?: number;
  visual?: {source_enabled?: boolean; interval_rule?: {enabled?: boolean; interval_ms?: number}; change_rule?: {enabled?: boolean; frame_diff_threshold?: number; min_interval_ms?: number}};
  audio?: {source_enabled?: boolean; vad_rule?: {enabled?: boolean; vad_threshold?: number; speech_start_frames?: number; speech_end_silence_ms?: number; max_segment_ms?: number}};
  conditional?: {enabled?: boolean; speech_visual_boost?: {enabled?: boolean; active_interval_ms?: number; post_speech_hold_ms?: number}};
}
export interface ActivitySource {kind: 'browser_media_replay' | 'glass_live'; has_video: boolean; has_audio: boolean; duration_ms?: number | null; monotonic_origin_ms: number; media_origin_ms?: number}
export interface ActivityStart {
  schema_version?: 'aios2.agent_activity.start/v1alpha1'; instruction: string; source: ActivitySource;
  observation_policy: ObservationPolicy; provider_profile_id?: string | null; skill_names?: string[];
  allowed_tool_ids?: string[] | null; experience_product_id?: string | null; experience_user_context?: string;
  request_id?: string;
  accepts_user_turns?: boolean;
}
export interface ActivityMessage {schema_version?: 'aios2.agent_activity.message/v1alpha1'; client_message_id: string; activity_id: string; text: string; skill_names?: string[]}
/** HTTP acknowledgement of one accepted message in the existing Activity. */
export interface ActivityMessageReceipt {activity_id: string; session_id: string; client_message_id: string; status: 'accepted'}
export interface ActivityView extends JsonObject {
  activity_id: string; session_id: string; instruction: string; source_id: string;
  status: 'starting' | 'active' | 'stopping' | 'stopped' | 'failed';
  experience_product_id: string | null; experience_mode: 'realtime' | 'guardian' | null;
  policy: ObservationPolicy; started_at: string; stopped_at: string | null;
}
export interface MediaSourceSnapshot extends JsonObject {source_id: string; generation: number; clock_id: string; status: string; policy: ObservationPolicy}
export interface ActivityAccepted {type: 'agent.activity.accepted' | 'agent.activity.reattached'; activity: ActivityView; source: MediaSourceSnapshot}
export interface ActivityReattach {activity_id: string; monotonic_origin_ms: number; media_origin_ms: number; source_id?: string; generation?: number}
export interface MediaIdentity {activity_id: string; source_id: string; generation: number; sequence: number}
/** image uses the same complete data URL format as ImagePut. */
export interface VisualPut extends MediaIdentity {image: string; media_type: ImageMediaType; media_time_ms: number; capture_monotonic_ms: number; frame_diff?: number; raw_callback_count?: number}
export interface AudioPut extends MediaIdentity {pcm16: string; sample_rate: number; channels?: number; media_time_start_ms: number; media_time_end_ms: number; capture_monotonic_ms: number}
export interface MediaAccepted {type: 'source.visual.accepted' | 'source.audio.accepted'; sequence: number; observation_id?: string | null; observation_ids?: string[]; disposition?: 'backpressure_dropped' | string}
/** image must be a data:image/{png,jpeg,webp};base64,... URL, not bare Base64. */
export interface ImagePut {client_payload_id: string; image: string; media_type: ImageMediaType; media_time_ms?: number}
export interface ImageAccepted {type: 'payload.image.accepted'; client_payload_id: string; payload_ref: string; sha256: string; size_bytes: number; media_type: ImageMediaType; expires_at: string}
export interface ToolApproval extends JsonObject {approval_id: string; session_id: string}
export interface RuntimeSnapshot {permission_mode: PermissionMode; approvals: ToolApproval[]; activity: ActivityView | null; source: MediaSourceSnapshot | null}
export interface ExperienceProduct extends JsonObject {product_id: string; kind: 'experience'; slug: string; name: string; summary: string; version: string; installed: boolean; enabled: boolean; experience_mode?: 'realtime' | 'guardian'; release_status: string; uninstallable?: boolean}
export interface ExperienceConfig extends JsonObject {schema_version: 'aios.experience_launch/v1'; product_id: string; slug: string; version: string; digest: string; mode: 'realtime' | 'guardian'; instruction: string; input_kind: 'media' | 'runtime_events'; observation_policy: ObservationPolicy | null; skill_names: string[]; tool_names: string[]; model_invocable: boolean}
export interface InstallationResult extends JsonObject {installed: boolean; enabled: boolean; product_id: string}
export const CAPABILITY_NAMES = ['glass_live', 'experience_delegation', 'trusted_mcp_metadata', 'idempotent_activity_start', 'typed_mcp_images', 'user_output_classification', 'agent_model_concurrency'] as const;
export type CapabilityName = typeof CAPABILITY_NAMES[number];
export interface RuntimeCapabilities {schema_version: 'aios2.capabilities/v1'; contract_version: string; extensions: Record<CapabilityName, boolean>; agent_model_slots: number}
export type CapabilityReport = {mode: 'supported'; capabilities: RuntimeCapabilities} | {mode: 'compatibility'; reason: 'capability_endpoint_missing' | 'contract_version_unsupported'; capabilities: RuntimeCapabilities | null; unsupported: readonly CapabilityName[]};
/** A minimal fetch interface, accepted by native fetch in browsers, RN, Bun and Node. */
export interface FetchResponse {ok: boolean; status: number; text(): Promise<string>}
export type FetchTransport = (url: string, init: {method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal}) => Promise<FetchResponse>;
type SocketHandler<T> = {handle(event: T): void}['handle'];
export interface RuntimeSocket {
  readonly readyState: number;
  send(data: string): void; close(code?: number, reason?: string): void;
  onopen: SocketHandler<unknown> | null;
  onmessage: SocketHandler<{data: unknown}> | null;
  onerror: SocketHandler<unknown> | null;
  onclose: SocketHandler<{code?: number; reason?: string}> | null;
}
export interface SocketContext {url: string; sessionId: string; headers: Record<string, string>}
export type SocketFactory = (context: SocketContext) => RuntimeSocket | Promise<RuntimeSocket>;
export interface StreamOptions {
  afterSequence?: number;
  onEvent?: (event: RuntimeEvent, delivery: EventDelivery) => void;
  onOutput?: (output: FormalOutput) => void;
  onMessage?: (message: JsonObject) => void;
  onError?: (error: import('./errors.js').RuntimeClientError) => void;
  onClose?: (event: {code?: number; reason?: string}) => void;
}
/** Host timer injection keeps bounded waits active when an Android Activity is backgrounded. */
export interface RuntimeTimers {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const defaultRuntimeTimers: RuntimeTimers = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
};
export interface RuntimeClientOptions {baseUrl: string; token?: string | (() => string | Promise<string>); fetch?: FetchTransport; timers?: RuntimeTimers; socketFactory?: SocketFactory; requestTimeoutMs?: number}
