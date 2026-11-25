/**
 * Merge partial patches and flush once after `delayMs` of quiet time.
 * Uses global setTimeout so Jest fake timers can advance debounced writes.
 */
export function createDebouncedPatchFlusher<T extends Record<string, unknown>>(
  flush: (patch: T) => void,
  delayMs: number,
  timers?: {setTimeout(fn: () => void, delay: number): number; clearTimeout(id: number): void},
) {
  let pending = {} as T
  let timer: ReturnType<typeof setTimeout> | null = null

  const schedule = (callback: () => void) => {
    timer = (timers ? timers.setTimeout(callback, delayMs) : setTimeout(callback, delayMs)) as ReturnType<
      typeof setTimeout
    >
  }

  const enqueue = (patch: Partial<T>) => {
    pending = {...pending, ...patch}
    if (timer != null) {
      if (timers) timers.clearTimeout(timer as unknown as number)
      else clearTimeout(timer)
    }
    schedule(() => {
      timer = null
      const batch = pending
      pending = {} as T
      if (Object.keys(batch).length > 0) flush(batch)
    })
  }
  enqueue.cancel = () => {
    if (timer != null) {
      if (timers) timers.clearTimeout(timer as unknown as number)
      else clearTimeout(timer)
    }
    timer = null
    pending = {} as T
  }
  return enqueue
}
