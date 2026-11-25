/**
 * Precise types for the perception and subscription-control contracts.
 *
 * The generated `contracts/aios/aios-contracts.ts` types StreamRequest and
 * StreamChunk as `{[k: string]: unknown}` (their conditional `allOf` is lost
 * in generation; contract issue #7), so the shapes the Host and SDK actually
 * pass around are spelled out here. Names and fields follow the JSON Schemas
 * one to one.
 */
import type {
  SignalReading as ContractSignalReading,
  SignalValue,
  Subscription as ContractSubscription,
  SubscriptionEvent as ContractSubscriptionEvent,
  SubscriptionStatus as ContractSubscriptionStatus,
  StateChanged as ContractStateChanged,
  Expr as ContractExpr,
  Leaf as ContractLeaf,
} from "../../../../contracts/aios/aios-contracts"

export type {SignalValue}
export type SignalReading = ContractSignalReading
export type Subscription = ContractSubscription
export type SubscriptionEvent = ContractSubscriptionEvent
export type SubscriptionStatus = ContractSubscriptionStatus
export type StateChanged = ContractStateChanged
export type Expr = ContractExpr
export type Leaf = ContractLeaf

export const SCHEMA_VERSION = "v1alpha" as const

export type VideoFps = 1 | 2 | 7 | 15 | 24 | 30
export type VideoResolution = "360p" | "540p" | "720p"
export type AudioChunkMs = 20 | 40 | 100

export interface VideoOptions {fps?: VideoFps; max_resolution?: VideoResolution; keep_latest?: number}
export interface AudioOptions {sample_rate_hz?: 16000; format?: "pcm_s16le"; chunk_ms?: AudioChunkMs}

export type StreamRequest =
  | {schema_version: "v1alpha"; source: "video"; video?: VideoOptions}
  | {schema_version: "v1alpha"; source: "audio"; audio?: AudioOptions}

export type StreamChunk =
  | {schema_version: "v1alpha"; stream_id: string; seq: number; captured_at: number; dropped_before?: number; source: "video"; mime: "image/jpeg"; width: number; height: number; data_base64: string}
  | {schema_version: "v1alpha"; stream_id: string; seq: number; captured_at: number; dropped_before?: number; source: "audio"; mime: "audio/pcm"; samples: number; data_base64: string}

/** Not in the contract yet (issue #1): what the Host answers when a stream opens, with the values that actually took effect. */
export type StreamOpened =
  | {schema_version: "v1alpha"; stream_id: string; source: "video"; video: Required<VideoOptions>; adjustments: string[]}
  | {schema_version: "v1alpha"; stream_id: string; source: "audio"; audio: Required<AudioOptions>; adjustments: string[]}

export type ErrorCode =
  | "aios.error.invalid_payload" | "aios.error.unknown_signal" | "aios.error.invalid_condition" | "aios.error.permission_denied"
  | "aios.error.quota_exceeded" | "aios.error.duplicate_subscription" | "aios.error.not_found" | "aios.error.unsupported_operation"
  | "aios.error.evidence_expired" | "aios.error.internal" | "aios.error.too_large"

export interface ContractError {code: ErrorCode; message: string; retryable: boolean; path?: string; missing_permissions?: string[]}

export type Result<T> = {ok: true; value: T} | {ok: false; error: ContractError}

export const contractError = (code: ErrorCode, message: string, extra: {path?: string; missing_permissions?: string[]; retryable?: boolean} = {}): ContractError => ({
  code, message: message.slice(0, 256), retryable: extra.retryable ?? false,
  ...(extra.path ? {path: extra.path} : {}), ...(extra.missing_permissions?.length ? {missing_permissions: extra.missing_permissions} : {}),
})
export const fail = <T = never>(code: ErrorCode, message: string, extra?: {path?: string; missing_permissions?: string[]; retryable?: boolean}): Result<T> => ({ok: false, error: contractError(code, message, extra)})
export const ok = <T>(value: T): Result<T> => ({ok: true, value})

export class ContractFailure extends Error {
  constructor(readonly error: ContractError) {super(error.message); this.name = "ContractFailure"}
}
