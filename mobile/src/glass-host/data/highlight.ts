/**
 * 搜索高亮: split a snippet into the parts that matched the query and the
 * parts that did not, so the screen can bold the hits. Case-insensitive, every
 * occurrence, and a query of several words (space-separated) marks each word.
 */
export type Segment = {text: string; hit: boolean}

export function highlightSegments(text: string, query: string): Segment[] {
  const words = [...new Set(query.trim().split(/\s+/).filter(Boolean))]
  if (!text || !words.length) return text ? [{text, hit: false}] : []
  const lower = text.toLowerCase()
  const marks: [number, number][] = []
  for (const word of words) {
    const needle = word.toLowerCase()
    let from = 0
    while (from <= lower.length) {
      const at = lower.indexOf(needle, from)
      if (at < 0) break
      marks.push([at, at + needle.length])
      from = at + needle.length
    }
  }
  marks.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const segments: Segment[] = []
  let cursor = 0
  for (const [start, end] of marks) {
    if (end <= cursor) continue
    const begin = Math.max(start, cursor)
    if (begin > cursor) segments.push({text: text.slice(cursor, begin), hit: false})
    segments.push({text: text.slice(begin, end), hit: true})
    cursor = end
  }
  if (cursor < text.length) segments.push({text: text.slice(cursor), hit: false})
  return segments
}
