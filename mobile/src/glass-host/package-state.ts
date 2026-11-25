import semver from "semver"
import {assertMiniappSegment, miniappEntryPath} from "../../modules/engine/src/services/miniappPaths"
import {fail} from "./package-format"
import type {ManagedPackage, PackageState, PackageVersion} from "./package-manager"

/** Persisted data is an input boundary, including an interrupted transaction's recovery journal. */
export function parsePackageState(value: unknown): PackageState {
  const object = (v: unknown): Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) fail("invalid_registry")
    return v as Record<string, unknown>
  }
  const text = (v: unknown): string => {
    if (typeof v !== "string") fail("invalid_registry")
    return v
  }
  const version = (v: unknown): PackageVersion => {
    const p = object(v)
    if (
      !semver.valid(text(p.version)) ||
      text(p.version).startsWith("v") ||
      !/^[a-f0-9]{64}$/.test(text(p.digest)) ||
      (p.signer !== null && !/^[a-f0-9]{64}$/.test(text(p.signer)))
    )
      fail("invalid_registry")
    const files = object(p.files)
    if (!Object.keys(files).length || !files["miniapp.json"]) fail("invalid_registry")
    for (const [path, hash] of Object.entries(files)) {
      miniappEntryPath(path)
      if (!/^[a-f0-9]{64}$/.test(text(hash))) fail("invalid_registry")
    }
    return {
      version: text(p.version),
      digest: text(p.digest),
      signer: p.signer as string | null,
      files: {...files} as Record<string, string>,
    }
  }
  const record = (v: unknown): ManagedPackage => {
    const p = object(v)
    assertMiniappSegment(p.packageName, "package")
    if (
      !text(p.name).trim() ||
      text(p.name).length > 120 ||
      typeof p.enabled !== "boolean" ||
      !Array.isArray(p.versions)
    )
      fail("invalid_registry")
    const versions = p.versions.map(version)
    if (
      !versions.some((v) => v.version === p.active) ||
      new Set(versions.map((v) => v.version)).size !== versions.length ||
      new Set(versions.map((v) => v.signer).filter(Boolean)).size > 1
    )
      fail("invalid_registry")
    return {
      packageName: text(p.packageName),
      name: text(p.name),
      active: text(p.active),
      enabled: p.enabled,
      versions,
      ...(p.error !== undefined ? {error: text(p.error)} : {}),
    }
  }
  try {
    const s = object(value)
    if (s.schema !== 1 || !Array.isArray(s.packages) || (s.pending && s.removing)) fail("invalid_registry")
    const packages = s.packages.map(record)
    if (new Set(packages.map((p) => p.packageName)).size !== packages.length) fail("invalid_registry")
    const result: PackageState = {schema: 1, packages}
    if (s.removing !== undefined) {
      const name = text(s.removing)
      if (!packages.some((p) => p.packageName === name && !p.enabled)) fail("invalid_registry")
      result.removing = name
    }
    if (s.pending !== undefined) {
      const p = object(s.pending),
        after = record(p.after),
        before = p.before === null ? null : record(p.before)
      const committed = packages.find((v) => v.packageName === after.packageName) ?? null
      if (before?.packageName && before.packageName !== after.packageName) fail("invalid_registry")
      if (JSON.stringify(before) !== JSON.stringify(committed)) fail("invalid_registry")
      if (p.added !== undefined && (p.added !== after.active || before?.versions.some((v) => v.version === p.added)))
        fail("invalid_registry")
      result.pending = {before, after, ...(p.added !== undefined ? {added: text(p.added)} : {})}
    }
    return result
  } catch {
    fail("invalid_registry")
  }
}
