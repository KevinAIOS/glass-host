/** Normalize paths before comparing directory boundaries; encoded separators fail closed. */
export function isMiniappNavigation(value: string, directory: string): boolean {
  if (value === "about:blank") return true
  try {
    const url = new URL(value), base = new URL(directory)
    if (url.protocol !== "file:" || base.protocol !== "file:" || url.host !== base.host) return false
    const path = decodeURIComponent(url.pathname), root = decodeURIComponent(base.pathname).replace(/\/+$/, "") + "/"
    if (/[\\\x00-\x1f]/.test(path) || path.split("/").some(p => p === ".." || p === ".")) return false
    return path.startsWith(root)
  } catch { return false }
}
