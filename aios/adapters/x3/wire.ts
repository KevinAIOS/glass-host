import {Buffer} from "buffer"

export const X3_SERVICE = "91d36f70-f5a1-4b09-a4d5-a13a0a0e0310"
export const X3_WRITE = "91d36f70-f5a1-4b09-a4d5-a13a0a0e0311"
export const X3_NOTIFY = "91d36f70-f5a1-4b09-a4d5-a13a0a0e0312"
export const MAX_FRAME_BYTES = 262144
export const MAX_REQUEST_BYTES = 8192
export type Json = null | boolean | number | string | Json[] | {[key: string]: Json}
export type JsonObject = {[key: string]: Json}
type Base = {v: 1; session: string}
export type X3Request = Base & {kind: "request"; id: string; op: string; payload: JsonObject}
export type X3Cancel = Base & {kind: "cancel"; id: string}
export type X3Response = Base & {kind: "response"; id: string} &
  ({ok: true; value: Json} | {ok: false; error: {code: string}})
export type X3Event = Base & {kind: "event"; sequence: number; name: string; payload: JsonObject}
export type X3Message = X3Request | X3Cancel | X3Response | X3Event
export class X3Error extends Error {
  constructor(readonly code: string) {super(code); this.name = "X3Error"}
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128
const name = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9._-]{1,64}$/.test(v)

/** JSON.parse is the boundary; neither caller supplied objects nor native error strings are trusted. */
export function parseMessage(text: string): X3Message {
  let m: unknown
  try {m = JSON.parse(text)} catch {throw new X3Error("invalid_json")}
  if (!object(m) || m.v !== 1 || !id(m.session)) throw new X3Error("invalid_envelope")
  if (m.kind === "request" && id(m.id) && name(m.op) && object(m.payload)) return m as X3Request
  if (m.kind === "cancel" && id(m.id)) return m as X3Cancel
  if (m.kind === "response" && id(m.id)) {
    if (m.ok === true && Object.prototype.hasOwnProperty.call(m, "value")) return m as X3Response
    if (m.ok === false && object(m.error) && name(m.error.code)) return m as X3Response
  }
  if (m.kind === "event" && Number.isSafeInteger(m.sequence) && (m.sequence as number) > 0 && name(m.name) && object(m.payload))
    return m as X3Event
  throw new X3Error("invalid_message")
}

export function encodeMessage(message: X3Message, maxBytes = MAX_FRAME_BYTES): Uint8Array {
  const text = JSON.stringify(message)
  parseMessage(text)
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length === 0 || bytes.length > Math.min(maxBytes, MAX_FRAME_BYTES)) throw new X3Error("frame_too_large")
  const framed = Buffer.allocUnsafe(bytes.length + 4)
  framed.writeUInt32BE(bytes.length, 0)
  bytes.copy(framed, 4)
  return new Uint8Array(framed)
}

/** One bounded frame buffer per connection; disconnect discards every incomplete fragment. */
export class X3FrameDecoder {
  private header = new Uint8Array(4)
  private headerUsed = 0
  private body?: Uint8Array
  private bodyUsed = 0
  reset() {this.headerUsed = 0; this.body = undefined; this.bodyUsed = 0}
  push(chunk: Uint8Array): X3Message[] {
    if (chunk.length > 4096) {this.reset(); throw new X3Error("invalid_att_chunk")}
    const out: X3Message[] = []
    let offset = 0
    try {
      while (offset < chunk.length) {
        if (!this.body) {
          const size = Math.min(4 - this.headerUsed, chunk.length - offset)
          this.header.set(chunk.subarray(offset, offset + size), this.headerUsed)
          this.headerUsed += size; offset += size
          if (this.headerUsed < 4) break
          const length = new DataView(this.header.buffer).getUint32(0, false)
          if (length < 1 || length > MAX_FRAME_BYTES) throw new X3Error("invalid_frame_length")
          this.body = new Uint8Array(length)
        }
        const size = Math.min(this.body.length - this.bodyUsed, chunk.length - offset)
        this.body.set(chunk.subarray(offset, offset + size), this.bodyUsed)
        this.bodyUsed += size; offset += size
        if (this.bodyUsed === this.body.length) {
          const bytes = Buffer.from(this.body)
          const text = bytes.toString("utf8")
          // Buffer's decoder replaces malformed UTF-8; a round-trip rejects that substitution.
          if (!Buffer.from(text, "utf8").equals(bytes)) throw new X3Error("invalid_utf8")
          out.push(parseMessage(text)); this.reset()
        }
      }
      return out
    } catch (error) {this.reset(); throw error}
  }
}
