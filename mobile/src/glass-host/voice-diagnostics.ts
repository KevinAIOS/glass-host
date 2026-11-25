import {OWN_VOICE_DBFS, ownVoiceOf} from "./self-gate"

export type VoiceDiagnosticPhase = "utterance_start" | "utterance_wake" | "final" | "abandoned"
export type VoiceDecisionReason = "native_start" | "native_wake" | "final_received" | "empty_final" | "echo_dropped" |
  "wake_only" | "no_local_lock" | "whole_utterance_routing" | "native_abandoned"
export type SelfGateReason = "test_bypass" | "glasses_sco_at_or_above_threshold" | "glasses_sco_below_threshold" |
  "speech_level_unavailable" | "phone_mic_identity_unknown" | "input_route_unknown" | "prior_utterance_self_gate"
export type VoiceDiagnostic = {
  schema_version: "v1"
  utterance_id: string
  phase: VoiceDiagnosticPhase
  native_generation: number
  timestamp_ms: number
  wake_detected: boolean | null
  input_route: "glasses_sco" | "phone_mic_fallback" | "unknown"
  wake_confidence: null
  input_dbfs: number | null
  snr_db: null
  asr_confidence: null
  p_self: number | null
  self_gate_bypassed: boolean
  self_gate_reason: SelfGateReason
  decision_reason: VoiceDecisionReason
  missing: {
    wake_confidence: "native_not_exposed"
    snr_db: "native_not_exposed"
    asr_confidence: "native_not_exposed"
    input_dbfs?: "no_voiced_level_in_event"
    p_self?: "speech_level_unavailable" | "phone_mic_identity_unknown" | "input_route_unknown"
  }
}
type NativeDiagnosticInput = {type: string; utteranceId?: string; generation: number; timestamp: number;
  wake?: boolean; speechDbfs?: unknown}
const phases: readonly string[] = ["utterance_start", "utterance_wake", "final", "abandoned"]
const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null

/** Observes the existing decision only. Native KWS/ASR confidence and noise level are not exposed. */
export function voiceDiagnosticOf(event: NativeDiagnosticInput, context: {route: unknown; bypass: boolean;
  pSelf: number | null; decisionReason: VoiceDecisionReason; wakeDetected?: boolean | null}): VoiceDiagnostic | null {
  if (!phases.includes(event.type) || !event.utteranceId || event.utteranceId.length > 128 ||
      !/^[A-Za-z0-9_.:-]+$/.test(event.utteranceId) || !Number.isSafeInteger(event.generation) || event.generation < 0 ||
      !Number.isSafeInteger(event.timestamp) || event.timestamp < 0) return null
  const dbfs = finite(event.speechDbfs)
  const pSelf = finite(context.pSelf)
  const route = context.route === "glasses_sco" || context.route === "phone_mic_fallback" ? context.route : "unknown"
  const currentSelf = ownVoiceOf(context.route, dbfs, context.bypass)
  const reason: SelfGateReason = pSelf !== null && pSelf !== currentSelf ? "prior_utterance_self_gate" :
    context.bypass ? "test_bypass" : route === "phone_mic_fallback" ? "phone_mic_identity_unknown" :
      route !== "glasses_sco" ? "input_route_unknown" : dbfs === null ? "speech_level_unavailable" :
        dbfs >= OWN_VOICE_DBFS ? "glasses_sco_at_or_above_threshold" : "glasses_sco_below_threshold"
  const missing: VoiceDiagnostic["missing"] = {wake_confidence: "native_not_exposed", snr_db: "native_not_exposed",
    asr_confidence: "native_not_exposed"}
  if (dbfs === null) missing.input_dbfs = "no_voiced_level_in_event"
  if (pSelf === null) missing.p_self = route === "phone_mic_fallback" ? "phone_mic_identity_unknown" :
    route === "glasses_sco" ? "speech_level_unavailable" : "input_route_unknown"
  return {schema_version: "v1", utterance_id: event.utteranceId, phase: event.type as VoiceDiagnosticPhase,
    native_generation: event.generation, timestamp_ms: event.timestamp,
    wake_detected: typeof event.wake === "boolean" ? event.wake : context.wakeDetected ?? null,
    input_route: route, wake_confidence: null, input_dbfs: dbfs, snr_db: null, asr_confidence: null,
    p_self: pSelf, self_gate_bypassed: context.bypass, self_gate_reason: reason,
    decision_reason: context.decisionReason, missing}
}
