/**
 * Contract validation for what crosses the SDK ↔ Host boundary.
 *
 * Mirrors `contracts/perception/v1alpha/*.schema.json`, `signals.catalog.json`
 * and the extra rules in the contract's `check.py` (nesting ≤ 3, ≤ 8 leaves,
 * operator/value/param rules per signal type). Hand-written because the phone
 * only ships ajv 6 (draft-07) and no new dependency may be installed; the
 * contract fixtures are replayed in `validate.test.ts` to keep it honest.
 */
import {
  contractError, fail, ok, SCHEMA_VERSION,
  type AudioChunkMs, type ContractError, type Expr, type Leaf, type Result, type SignalReading, type StreamRequest, type Subscription,
  type SubscriptionEvent, type VideoFps, type VideoResolution,
} from "./contracts"
import {operatorsFor, signalById, type SignalDefinition} from "./signals/catalog"

const MAX_DEPTH = 3
const MAX_LEAVES = 8
const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const SIGNAL = /^[a-z]+(\.[a-z_]+)+$/
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const VIDEO_FPS = [1, 2, 7, 15, 24, 30]
const RESOLUTIONS = ["360p", "540p", "720p"]
const CHUNK_MS = [20, 40, 100]
const OPERATORS = ["eq", "in", "contains", "lt", "lte", "gt", "gte", "between", "is", "changes"]

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v)
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const extra = (doc: Obj, allowed: readonly string[]) => Object.keys(doc).find(key => !allowed.includes(key))

class Invalid extends Error {
  constructor(readonly error: ContractError) {super(error.message)}
}
const invalid = (message: string, path?: string, code: ContractError["code"] = "aios.error.invalid_payload") => new Invalid(contractError(code, message, {path}))
const guard = <T>(work: () => T): Result<T> => {
  try {return ok(work())} catch (error) {
    if (error instanceof Invalid) return {ok: false, error: error.error}
    return fail("aios.error.internal", error instanceof Error ? error.message : String(error))
  }
}
const requireVersion = (doc: Obj, path = "") => {if (doc.schema_version !== SCHEMA_VERSION) throw invalid(`schema_version must be ${SCHEMA_VERSION}`, path ? `${path}.schema_version` : "schema_version")}

// ---------------------------------------------------------------------------
// stream()
// ---------------------------------------------------------------------------

export function validateStreamRequest(doc: unknown): Result<StreamRequest> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("stream request must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "source", "video", "audio"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (doc.source !== "video" && doc.source !== "audio") throw invalid("source must be video or audio", "source")
    if (doc.source === "video") {
      if ("audio" in doc) throw invalid("a video stream cannot carry audio options", "audio")
      const video = doc.video
      if (video !== undefined) {
        if (!isObj(video)) throw invalid("video must be an object", "video")
        const bad = extra(video, ["fps", "max_resolution", "keep_latest"])
        if (bad) throw invalid(`unexpected field ${bad}`, `video.${bad}`)
        if (video.fps !== undefined && !VIDEO_FPS.includes(video.fps as number)) throw invalid(`fps must be one of ${VIDEO_FPS.join(", ")}`, "video.fps")
        if (video.max_resolution !== undefined && !RESOLUTIONS.includes(video.max_resolution as string)) throw invalid("max_resolution must be 360p, 540p or 720p", "video.max_resolution")
        if (video.keep_latest !== undefined && (!isInt(video.keep_latest) || video.keep_latest < 1 || video.keep_latest > 8)) throw invalid("keep_latest must be an integer from 1 to 8", "video.keep_latest")
      }
      return {schema_version: SCHEMA_VERSION, source: "video", ...(video ? {video: video as {fps?: VideoFps; max_resolution?: VideoResolution; keep_latest?: number}} : {})}
    }
    if ("video" in doc) throw invalid("an audio stream cannot carry video options", "video")
    const audio = doc.audio
    if (audio !== undefined) {
      if (!isObj(audio)) throw invalid("audio must be an object", "audio")
      const bad = extra(audio, ["sample_rate_hz", "format", "chunk_ms"])
      if (bad) throw invalid(`unexpected field ${bad}`, `audio.${bad}`)
      if (audio.sample_rate_hz !== undefined && audio.sample_rate_hz !== 16000) throw invalid("sample_rate_hz must be 16000", "audio.sample_rate_hz")
      if (audio.format !== undefined && audio.format !== "pcm_s16le") throw invalid("format must be pcm_s16le", "audio.format")
      if (audio.chunk_ms !== undefined && !CHUNK_MS.includes(audio.chunk_ms as number)) throw invalid("chunk_ms must be 20, 40 or 100", "audio.chunk_ms")
    }
    return {schema_version: SCHEMA_VERSION, source: "audio", ...(audio ? {audio: audio as {sample_rate_hz?: 16000; format?: "pcm_s16le"; chunk_ms?: AudioChunkMs}} : {})}
  })
}

// ---------------------------------------------------------------------------
// sub()
// ---------------------------------------------------------------------------

function checkLeafValue(leaf: Obj, signal: SignalDefinition, path: string) {
  const op = leaf.op as string
  const value = leaf.value
  const bad = (message: string) => invalid(`${signal.id}: ${message}`, path, "aios.error.invalid_condition")
  if (!operatorsFor(signal.type).includes(op as never)) throw bad(`operator ${op} is not allowed for ${signal.type} signals`)
  if (op === "changes") {
    if ("value" in leaf) throw bad("changes takes no value")
  } else if (signal.type === "category") {
    const values = op === "in" ? value : [value]
    if (!Array.isArray(values) || values.some(v => !signal.values?.includes(v as string))) throw bad(`value must be one of ${signal.values?.join(", ")}`)
  } else if (signal.type === "text") {
    if (typeof value !== "string" || !value) throw bad("value must be text")
  } else if (signal.type === "number") {
    if (op === "between") {
      if (!Array.isArray(value) || value.length !== 2 || !value.every(isNum) || (value[0] as number) >= (value[1] as number)) throw bad("between needs [low, high]")
    } else if (!isNum(value)) throw bad("value must be a number")
  } else if (signal.type === "boolean") {
    if (typeof value !== "boolean") throw bad("value must be true or false")
  } else if (signal.type === "time_of_day") {
    const values = op === "between" ? value : [value]
    if (!Array.isArray(values) || values.length !== (op === "between" ? 2 : 1) || values.some(v => typeof v !== "string" || !HHMM.test(v))) throw bad("time values must be HH:MM")
  }
  const specs = signal.params ?? {}
  const params = isObj(leaf.params) ? leaf.params : {}
  for (const key of Object.keys(params)) if (!(key in specs)) throw bad(`unknown param ${key}`)
  for (const [key, spec] of Object.entries(specs)) {
    if (!(key in params)) {if (spec.required) throw bad(`missing param ${key}`); continue}
    const v = params[key]
    if (spec.type === "number" && !isNum(v)) throw bad(`param ${key} must be a number`)
    if (spec.type === "integer" && !isInt(v)) throw bad(`param ${key} must be an integer`)
    if ((spec.type === "number" || spec.type === "integer") && ((spec.minimum !== undefined && (v as number) < spec.minimum) || (spec.maximum !== undefined && (v as number) > spec.maximum))) throw bad(`param ${key} out of range`)
    if (spec.type === "array" && (!Array.isArray(v) || v.length < (spec.minItems ?? 0) || v.length > (spec.maxItems ?? Infinity) || v.some(item => typeof item !== "string" || !item || item.length > 32))) throw bad(`param ${key} must be a list of ${spec.minItems}-${spec.maxItems} short words`)
  }
}

/** Returns the number of leaves. */
function checkExpr(expr: unknown, path: string, depth: number): number {
  if (!isObj(expr)) throw invalid("condition must be an object", path)
  const keys = Object.keys(expr)
  const combinator = (["all", "any", "not"] as const).find(key => key in expr)
  if (combinator) {
    if (keys.length !== 1) throw invalid(`${combinator} takes no other fields`, path)
    if (depth + 1 > MAX_DEPTH) throw invalid(`nesting deeper than ${MAX_DEPTH}`, path, "aios.error.invalid_condition")
    if (combinator === "not") return checkExpr(expr.not, `${path}.not`, depth + 1)
    const children = expr[combinator]
    if (!Array.isArray(children) || children.length < 2 || children.length > 8) throw invalid(`${combinator} needs 2 to 8 conditions`, `${path}.${combinator}`)
    return children.reduce<number>((count, child, index) => count + checkExpr(child, `${path}.${combinator}[${index}]`, depth + 1), 0)
  }
  const unexpected = extra(expr, ["signal", "op", "value", "params", "for_ms"])
  if (unexpected) throw invalid(`unexpected field ${unexpected}`, `${path}.${unexpected}`)
  if (typeof expr.signal !== "string" || !SIGNAL.test(expr.signal)) throw invalid("signal must look like place.category", `${path}.signal`)
  if (!OPERATORS.includes(expr.op as string)) throw invalid(`op must be one of ${OPERATORS.join(", ")}`, `${path}.op`)
  const value = expr.value
  if (value !== undefined) {
    const okValue = (typeof value === "string" && value.length <= 128) || isNum(value) || typeof value === "boolean" ||
      (Array.isArray(value) && value.length >= 1 && value.length <= 32 && value.every(v => typeof v === "string" || isNum(v)))
    if (!okValue) throw invalid("value must be text, a number, true/false, or a list of up to 32 items", `${path}.value`)
  }
  if (expr.params !== undefined && (!isObj(expr.params) || Object.keys(expr.params).length > 8)) throw invalid("params must be an object with at most 8 fields", `${path}.params`)
  if (expr.for_ms !== undefined && (!isInt(expr.for_ms) || expr.for_ms < 0 || expr.for_ms > 3_600_000)) throw invalid("for_ms must be 0 to 3600000", `${path}.for_ms`)
  const signal = signalById(expr.signal)
  if (!signal) throw invalid(`unknown signal ${expr.signal}`, `${path}.signal`, "aios.error.unknown_signal")
  checkLeafValue(expr, signal, path)
  return 1
}

export function validateSubscription(doc: unknown): Result<Subscription> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("subscription must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "id", "when"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (typeof doc.id !== "string" || !ID.test(doc.id)) throw invalid("id must be 1 to 64 lowercase letters, digits, _ . or -", "id")
    const when = doc.when
    if (!isObj(when)) throw invalid("when is required", "when")
    if (when.kind === "signal") {
      const bad = extra(when, ["kind", "expr", "fire"])
      if (bad) throw invalid(`unexpected field ${bad}`, `when.${bad}`)
      if (when.fire !== undefined && when.fire !== "enter" && when.fire !== "leave") throw invalid("fire must be enter or leave", "when.fire")
      const leaves = checkExpr(when.expr, "when.expr", 0)
      if (leaves > MAX_LEAVES) throw invalid(`more than ${MAX_LEAVES} conditions`, "when.expr", "aios.error.invalid_condition")
    } else if (when.kind === "semantic") {
      const bad = extra(when, ["kind", "text"])
      if (bad) throw invalid(`unexpected field ${bad}`, `when.${bad}`)
      if (typeof when.text !== "string" || when.text.length < 2 || when.text.length > 500) throw invalid("text must be 2 to 500 characters", "when.text")
    } else throw invalid("when.kind must be signal or semantic", "when.kind")
    return doc as unknown as Subscription
  })
}

/** Leaves of a signal expression, in order. */
export function leavesOf(expr: Expr): Leaf[] {
  if ("all" in expr) return expr.all.flatMap(leavesOf)
  if ("any" in expr) return expr.any.flatMap(leavesOf)
  if ("not" in expr) return leavesOf(expr.not)
  return [expr]
}

// ---------------------------------------------------------------------------
// pause / resume / unsubscribe
// ---------------------------------------------------------------------------

export function validatePauseRequest(doc: unknown): Result<{schema_version: "v1alpha"; subscription_id: string; for_ms?: number}> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("pause request must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "subscription_id", "for_ms"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (typeof doc.subscription_id !== "string" || !ID.test(doc.subscription_id)) throw invalid("subscription_id is required", "subscription_id")
    if (doc.for_ms !== undefined && (!isInt(doc.for_ms) || doc.for_ms < 1000 || doc.for_ms > 86_400_000)) throw invalid("for_ms must be 1000 to 86400000", "for_ms")
    return doc as unknown as {schema_version: "v1alpha"; subscription_id: string; for_ms?: number}
  })
}

export function validateIdRequest(doc: unknown): Result<{schema_version: "v1alpha"; subscription_id: string}> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("request must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "subscription_id"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (typeof doc.subscription_id !== "string" || !ID.test(doc.subscription_id)) throw invalid("subscription_id is required", "subscription_id")
    return doc as unknown as {schema_version: "v1alpha"; subscription_id: string}
  })
}

// ---------------------------------------------------------------------------
// What the Host produces: readings and events (used by tests to keep outputs honest)
// ---------------------------------------------------------------------------

export function validateSignalReading(doc: unknown): Result<SignalReading> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("reading must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "signal", "available", "value", "unavailable_reason", "as_of"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (typeof doc.signal !== "string" || !SIGNAL.test(doc.signal)) throw invalid("signal is required", "signal")
    if (!signalById(doc.signal)) throw invalid(`unknown signal ${doc.signal}`, "signal", "aios.error.unknown_signal")
    if (typeof doc.available !== "boolean") throw invalid("available is required", "available")
    if (!isInt(doc.as_of) || doc.as_of < 0) throw invalid("as_of is required", "as_of")
    if (doc.available) {
      if (!("value" in doc)) throw invalid("an available reading needs a value", "value")
      if ("unavailable_reason" in doc) throw invalid("an available reading has no unavailable_reason", "unavailable_reason")
      if (!["string", "number", "boolean"].includes(typeof doc.value) && doc.value !== null) throw invalid("value must be text, number, boolean or null", "value")
    } else {
      if (!["permission_denied", "device_disconnected", "not_supported", "no_data_yet"].includes(doc.unavailable_reason as string)) throw invalid("unavailable_reason is required", "unavailable_reason")
      if ("value" in doc) throw invalid("an unavailable reading has no value", "value")
    }
    return doc as unknown as SignalReading
  })
}

export function validateSubscriptionEvent(doc: unknown): Result<SubscriptionEvent> {
  return guard(() => {
    if (!isObj(doc)) throw invalid("event must be an object")
    requireVersion(doc)
    const unexpected = extra(doc, ["schema_version", "event_id", "subscription_id", "kind", "occurred_at", "delivered_at", "signals", "confidence", "description", "evidence"])
    if (unexpected) throw invalid(`unexpected field ${unexpected}`, unexpected)
    if (typeof doc.event_id !== "string" || !doc.event_id || doc.event_id.length > 128) throw invalid("event_id is required", "event_id")
    if (typeof doc.subscription_id !== "string" || !ID.test(doc.subscription_id)) throw invalid("subscription_id is required", "subscription_id")
    if (doc.kind !== "signal" && doc.kind !== "semantic") throw invalid("kind must be signal or semantic", "kind")
    if (!isInt(doc.occurred_at) || doc.occurred_at < 0 || !isInt(doc.delivered_at) || doc.delivered_at < 0) throw invalid("occurred_at and delivered_at are required", "occurred_at")
    if (doc.signals !== undefined) {
      if (!isObj(doc.signals) || Object.keys(doc.signals).length > 16) throw invalid("signals must be an object with at most 16 entries", "signals")
      for (const name of Object.keys(doc.signals)) if (!signalById(name)) throw invalid(`unknown signal ${name}`, `signals.${name}`, "aios.error.unknown_signal")
    }
    if (doc.kind === "semantic") {
      if (!isNum(doc.confidence) || doc.confidence < 0 || doc.confidence > 1) throw invalid("a semantic event needs confidence 0..1", "confidence")
      if (typeof doc.description !== "string" || doc.description.length > 200) throw invalid("a semantic event needs a description", "description")
    } else if ("confidence" in doc || "description" in doc) throw invalid("a signal event carries no confidence or description", "confidence")
    if (doc.evidence !== undefined) {
      if (!isObj(doc.evidence) || extra(doc.evidence, ["token", "expires_at"]) || typeof doc.evidence.token !== "string" || doc.evidence.token.length < 16 || doc.evidence.token.length > 256 || !isInt(doc.evidence.expires_at)) throw invalid("evidence needs token and expires_at", "evidence")
    }
    return doc as unknown as SubscriptionEvent
  })
}
