import type {FormalOutput, OutputInterrupt, RuntimeEvent} from './types.js';
const OUTCOMES = ['played', 'display_only', 'suppressed'] as const;
const REASONS = ['user_rule', 'block_list', 'realtime_in_front', 'someone_else_speaking', 'glasses_disconnected', 'voice_delivered', 'no_display'] as const;
const FALLBACKS = ['voice', 'phone_notification'] as const;
/** The gate's OutputResult rides in public_payload.interrupt; anything malformed is treated as absent. */
export function toOutputInterrupt(value: unknown): OutputInterrupt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!OUTCOMES.includes(raw.outcome as OutputInterrupt['outcome'])) return undefined;
  return {
    outcome: raw.outcome as OutputInterrupt['outcome'],
    ...(REASONS.includes(raw.reason as NonNullable<OutputInterrupt['reason']>) ? {reason: raw.reason as OutputInterrupt['reason']} : {}),
    ...(FALLBACKS.includes(raw.fallback as NonNullable<OutputInterrupt['fallback']>) ? {fallback: raw.fallback as OutputInterrupt['fallback']} : {}),
    ...(typeof raw.rule_id === 'string' ? {rule_id: raw.rule_id} : {}),
    ...(typeof raw.output_ref === 'string' ? {output_ref: raw.output_ref} : {}),
    ...(Number.isSafeInteger(raw.at) ? {at: raw.at as number} : {}),
  };
}
export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<RuntimeEvent>;
  return typeof event.event_id === 'string' && typeof event.event_type === 'string' &&
    typeof event.session_id === 'string' && Number.isSafeInteger(event.sequence) && Number(event.sequence) > 0 &&
    !!event.public_payload && typeof event.public_payload === 'object' && !Array.isArray(event.public_payload);
}
/** Only formal public user output; commentary, tools, thinking and interim finals are excluded. */
export function toFormalOutput(event: RuntimeEvent, replayed = false): FormalOutput | null {
  if (event.visibility !== 'public') return null;
  const payload = event.public_payload;
  let phase: FormalOutput['phase'];
  if (event.event_type === 'assistant.final') {
    if (payload.interim === true || event.activity_id || payload.activity_id) return null;
    phase = 'completed';
  } else if (event.event_type === 'assistant.user_output') phase = 'completed';
  else {
    if (!event.event_type.startsWith('assistant.user_output.')) return null;
    const value = event.event_type.replace(/^assistant\.user_output\./, '');
    if (!['started', 'delta', 'completed', 'cancelled', 'failed'].includes(value)) return null;
    phase = value as FormalOutput['phase'];
    if (typeof payload.output_id !== 'string') return null;
  }
  const text = phase === 'delta' ? payload.text_delta : phase === 'completed' ? payload.content : '';
  if ((phase === 'delta' || phase === 'completed') && typeof text !== 'string') return null;
  const kind = payload.delivery_kind;
  return {
    output_id: typeof payload.output_id === 'string' ? payload.output_id : event.event_id,
    event_id: event.event_id, sequence: event.sequence, session_id: event.session_id,
    activity_id: event.activity_id ?? (typeof payload.activity_id === 'string' ? payload.activity_id : null),
    run_id: event.run_id ?? null, phase,
    delivery_kind: event.event_type === 'assistant.final' ? 'direct_response' : kind === 'direct_response' || kind === 'notification' ? kind : 'unknown',
    text: typeof text === 'string' ? text : '', replayed,
    ...(typeof event.occurred_at === 'string' ? {occurred_at: event.occurred_at} : {}),
    ...(typeof payload.delta_sequence === 'number' ? {delta_sequence: payload.delta_sequence} : {}),
    ...((interrupt) => (interrupt ? {interrupt} : {}))(toOutputInterrupt(payload.interrupt)),
  };
}
