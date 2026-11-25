import type {PresentationRequest} from "../../../miniapp/src/modules/interaction"
import type {SceneElementInput} from "../utils/display/scene"

export function validScene(input: unknown): input is SceneElementInput[] {
  if (!Array.isArray(input) || input.length > 64) return false
  const ids = new Set<string>()
  return input.every((el) => {
    if (!el || typeof el !== "object" || !["text", "image", "rect"].includes(el.type)) return false
    if (el.id !== undefined && (typeof el.id !== "string" || !el.id.length || el.id.length > 80 || ids.has(el.id)))
      return false
    if (el.id) ids.add(el.id)
    if (
      !el.box ||
      ![el.box.x, el.box.y, el.box.w, el.box.h].every(
        (n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 32768,
      )
    )
      return false
    if (el.box.w <= 0 || el.box.h <= 0) return false
    if (el.type === "text" && (typeof el.text !== "string" || el.text.length > 16384)) return false
    if (el.type === "image" && (typeof el.data !== "string" || el.data.length > 1048576)) return false
    const s = el.style
    return (
      s === undefined ||
      (s &&
        typeof s === "object" &&
        !Array.isArray(s) &&
        [s.border, s.radius].every(
          (v) => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 32768),
        ) &&
        (s.overflow === undefined || ["clip", "ellipsis"].includes(s.overflow)) &&
        (s.breakMode === undefined ||
          ["character", "character-no-hyphen", "word", "strict-word"].includes(s.breakMode)))
    )
  })
}
export function validPresentation(value: unknown): value is PresentationRequest {
  if (!value || typeof value !== "object") return false
  const v = value as PresentationRequest
  if (
    v.schema_version !== 1 ||
    typeof v.id !== "string" ||
    !v.id.length ||
    v.id.length > 80 ||
    !["developer_managed", "aios_managed", "hybrid"].includes(v.mode)
  )
    return false
  if (v.view !== undefined && !["main", "dashboard"].includes(v.view)) return false
  if (v.urgency !== undefined && !["normal", "urgent"].includes(v.urgency)) return false
  if (v.durationMs !== undefined && (!Number.isSafeInteger(v.durationMs) || v.durationMs < 1 || v.durationMs > 60000))
    return false
  if (v.elements !== undefined && !validScene(v.elements)) return false
  if (
    v.content !== undefined &&
    (!v.content ||
      typeof v.content.text !== "string" ||
      v.content.text.length > 16384 ||
      (v.content.title !== undefined && (typeof v.content.title !== "string" || v.content.title.length > 256)))
  )
    return false
  return v.mode === "developer_managed"
    ? !!v.elements
    : v.mode === "aios_managed"
    ? !!v.content
    : !!v.elements && !!v.content
}
