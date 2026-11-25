/** Explicit Host restart: release producers and pending deliveries before replacing the process. */
export function createHostRecovery(deps: {
  releaseDevice(): Promise<unknown>
  cancelDelivery(): Promise<unknown>
  restart(): Promise<void>
  deadline(expire: () => void): () => void
}) {
  let pending: Promise<void> | undefined
  return () => {
    if (pending) return pending
    pending = (async () => {
      let remove = () => {}
      const timeout = new Promise<void>(resolve => { remove = deps.deadline(resolve) })
      try {
        // A failed SDK teardown must not trap the recovery operation in that SDK.
        await Promise.race([
          Promise.allSettled([deps.releaseDevice, deps.cancelDelivery].map(release => Promise.resolve().then(release))),
          timeout,
        ])
      } finally { remove() }
      await deps.restart()
    })().finally(() => { pending = undefined })
    return pending
  }
}
