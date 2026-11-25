import {Buffer} from "buffer"
import nacl from "tweetnacl"
import semver from "semver"
import {packageProofText, type PackageProof} from "../../../aios/packages/glass-contract/src/packages"
export type {PackageProof} from "../../../aios/packages/glass-contract/src/packages"
import {assertMiniappSegment, miniappEntryPath} from "../../modules/engine/src/services/miniappPaths"

export const PACKAGE_RECEIPT = "aios-package.json"
export const MAX_ZIP_BYTES = 64 * 1024 * 1024
export const MAX_UNPACKED_BYTES = 128 * 1024 * 1024
export type PackageManifest = {
  packageName: string
  version: string
  name: string
  entry: {background?: string; ui?: string}
  permissions?: unknown[]
}
export class PackageError extends Error {
  constructor(public readonly code: string) {
    super(code)
  }
}
export function fail(code: string): never {
  throw new PackageError(code)
}
const obj = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail("invalid_manifest")
  return v as Record<string, unknown>
}
export function packageManifest(value: unknown): PackageManifest {
  const m = obj(value)
  assertMiniappSegment(m.packageName, "package")
  if (typeof m.version !== "string" || !semver.valid(m.version) || m.version.startsWith("v")) fail("invalid_version")
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 120) fail("invalid_manifest")
  if (
    m.sdkVersion !== undefined &&
    (typeof m.sdkVersion !== "string" ||
      !semver.valid(m.sdkVersion) ||
      !semver.satisfies(m.sdkVersion, ">=3.0.0 <4.0.0"))
  )
    fail("incompatible_version")
  if (
    m.minHostVersion !== undefined &&
    (typeof m.minHostVersion !== "string" || !semver.valid(m.minHostVersion) || semver.gt(m.minHostVersion, "3.2.0"))
  )
    fail("incompatible_version")
  const entry = m.entry === undefined ? {ui: "index.html"} : obj(m.entry)
  if (!entry.background && !entry.ui) fail("invalid_manifest")
  for (const v of [entry.background, entry.ui]) if (v !== undefined) miniappEntryPath(v)
  if (m.permissions !== undefined && !Array.isArray(m.permissions)) fail("invalid_manifest")
  return {...m, entry} as PackageManifest
}

/** Signed bytes are deterministic; miniapp.json and every payload file are covered. */
export function proofMessage(p: Omit<PackageProof, "signature">): Uint8Array {
  return Buffer.from(packageProofText(p), "utf8")
}
export function verifyPackageProof(
  value: unknown,
  manifest: PackageManifest,
  files: Record<string, string>,
): string | null {
  if (value === null) return null // Local unsigned packages require explicit confirmation in the Host.
  const p = obj(value)
  if (p.schema !== 1 || p.packageName !== manifest.packageName || p.version !== manifest.version)
    fail("invalid_signature")
  if (
    typeof p.publicKey !== "string" ||
    !/^[a-f0-9]{64}$/.test(p.publicKey) ||
    typeof p.signature !== "string" ||
    !/^[a-f0-9]{128}$/.test(p.signature)
  )
    fail("invalid_signature")
  const signedFiles = obj(p.files)
  if (Object.keys(signedFiles).length !== Object.keys(files).length || !files["miniapp.json"]) fail("invalid_signature")
  for (const [name, digest] of Object.entries(files)) if (signedFiles[name] !== digest) fail("digest_mismatch")
  if (
    !nacl.sign.detached.verify(
      proofMessage(p as Omit<PackageProof, "signature">),
      Buffer.from(p.signature, "hex"),
      Buffer.from(p.publicKey, "hex"),
    )
  )
    fail("invalid_signature")
  return p.publicKey
}

/** Inspect before native extraction: reject traversal, symlinks, ambiguous headers and oversized archives. */
export function inspectPackageZip(bytes: Uint8Array): Map<string, number> {
  if (bytes.length > MAX_ZIP_BYTES || bytes.length < 22) fail("invalid_archive")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (i: number) => view.getUint16(i, true)
  const u32 = (i: number) => view.getUint32(i, true)
  const extra = (start: number, length: number) => {
    const end = start + length
    for (let at = start; at < end; ) {
      if (at + 4 > end) fail("invalid_archive")
      const kind = u16(at),
        size = u16(at + 2)
      if ([0x0001, 0x7075, 0x6375].includes(kind) || at + 4 + size > end) fail("invalid_archive")
      at += 4 + size
    }
  }
  let end = bytes.length - 22
  while (end >= Math.max(0, bytes.length - 65557) && u32(end) !== 0x06054b50) end--
  if (end < Math.max(0, bytes.length - 65557) || end + 22 + u16(end + 20) !== bytes.length) fail("invalid_archive")
  const count = u16(end + 10),
    size = u32(end + 12),
    start = u32(end + 16)
  if (u16(end + 4) || u16(end + 6) || count !== u16(end + 8) || !count || count > 2048 || start + size !== end)
    fail("invalid_archive")
  const names = new Map<string, number>(),
    folded = new Set<string>()
  let offset = start,
    total = 0,
    localEnd = 0
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50) fail("invalid_archive")
    const flags = u16(offset + 8),
      method = u16(offset + 10),
      packed = u32(offset + 20),
      unpacked = u32(offset + 24)
    const length = u16(offset + 28),
      next = offset + 46 + length + u16(offset + 30) + u16(offset + 32)
    const local = u32(offset + 42),
      mode = u32(offset + 38) >>> 16
    if (
      next > end ||
      flags & ~0x808 ||
      ![0, 8].includes(method) ||
      ![0, 0x4000, 0x8000].includes(mode & 0xf000) ||
      u16(offset + 34)
    )
      fail("invalid_archive")
    extra(offset + 46 + length, u16(offset + 30))
    const rawName = bytes.slice(offset + 46, offset + 46 + length)
    const name = Buffer.from(rawName).toString("utf8"),
      directory = name.endsWith("/")
    const path = directory ? name.slice(0, -1) : name
    if (path.startsWith("./") || !Buffer.from(name, "utf8").equals(Buffer.from(rawName))) fail("invalid_archive")
    miniappEntryPath(path)
    if (folded.has(path.toLowerCase())) fail("invalid_archive")
    folded.add(path.toLowerCase())
    if (
      local < localEnd ||
      local + 30 > start ||
      u32(local) !== 0x04034b50 ||
      u16(local + 6) !== flags ||
      u16(local + 8) !== method ||
      u16(local + 26) !== length
    )
      fail("invalid_archive")
    const data = local + 30 + length + u16(local + 28)
    if (
      data + packed > start ||
      !Buffer.from(bytes.slice(local + 30, local + 30 + length)).equals(Buffer.from(rawName))
    )
      fail("invalid_archive")
    if (!(flags & 8) && (u32(local + 18) !== packed || u32(local + 22) !== unpacked)) fail("invalid_archive")
    extra(local + 30 + length, u16(local + 28))
    localEnd = data + packed
    total += unpacked
    if (total > MAX_UNPACKED_BYTES || (directory && unpacked)) fail("archive_too_large")
    if (!directory) names.set(path, unpacked)
    offset = next
  }
  if (offset !== end || !names.has("miniapp.json")) fail("invalid_archive")
  const fileNames = new Set([...names.keys()].map((name) => name.toLowerCase()))
  for (const name of fileNames) {
    const parts = name.split("/")
    for (let i = 1; i < parts.length; i++) if (fileNames.has(parts.slice(0, i).join("/"))) fail("invalid_archive")
  }
  return names
}
