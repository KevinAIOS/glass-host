/** Validate untrusted manifest paths before passing them to native file APIs. */
export function assertMiniappSegment(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) ||
    value.includes("..")
  )
    throw new Error(`Invalid miniapp ${label}`)
}

export function miniappEntryPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\\:%\x00-\x1f]/.test(value))
    throw new Error("Invalid miniapp entry path")
  const path = value.startsWith("./") ? value.slice(2) : value
  if (path.split("/").some((part) => !part || part === "." || part === ".."))
    throw new Error("Miniapp entry escapes its bundle")
  return path
}
