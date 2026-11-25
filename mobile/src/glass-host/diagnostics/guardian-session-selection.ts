type Cursor = {priority: number; history: number}

/** Read-only discovery from the existing account-scoped session list. A candidate
 * is not guardian evidence: only its public trace can establish that. Keep one
 * slot for history so continuously active guardians cannot starve stopped ones.
 * No additional timer or increased request budget: the panel's existing 5s /
 * two-session budget applies, only while the guardian page is foregrounded.
 */
export function guardianReadBatch(selected: string | null, active: readonly string[], sessions: readonly string[], cursor: Cursor, known: readonly string[] = []) {
  const valid = (id: string) => /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && !id.startsWith("code:")
  const priority = [...new Set([...(selected ? [selected] : []), ...active].filter(valid))].slice(0, 100)
  const candidates = [...new Set([...priority, ...known.filter(valid), ...sessions.filter(valid)])].slice(0, 100)
  const prioritySet = new Set(priority)
  const history = candidates.filter(id => !prioritySet.has(id))
  const ids: string[] = []
  const next = {...cursor}
  const take = (pool: string[], key: keyof Cursor, count: number) => {
    if (!pool.length) return
    for (let i = 0; i < Math.min(count, pool.length); i++) ids.push(pool[(next[key] + i) % pool.length])
    next[key] = (next[key] + Math.min(count, pool.length)) % pool.length
  }
  take(priority, "priority", history.length ? 1 : 2)
  take(history, "history", 2 - ids.length)
  return {candidates, ids, cursor: next}
}
