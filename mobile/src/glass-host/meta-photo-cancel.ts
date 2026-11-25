type CancellationPorts = {
  cancelNative(owner: string): Promise<unknown>
  cancelCaptures(owner: string): Promise<unknown>
  onNativeReleased?(): void
}

export function throwIfMetaPhotoCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error("OPERATION_CANCELLED"), {code: "OPERATION_CANCELLED"})
}

/** Capture ownership outlives route selection and is retired only by Native acknowledgement. */
export class MetaPhotoOwnerRegistry {
  private owners = new Map<string, symbol>()

  started(owner: string): void {this.owners.set(owner, Symbol(owner))}
  has(owner: string): boolean {return this.owners.has(owner)}

  async cancelNative(owner: string, cancel: (owner: string) => Promise<unknown>): Promise<void> {
    const started = this.owners.get(owner)
    await cancel(owner)
    const current = this.owners.get(owner)
    if (current !== undefined && current !== started)
      throw Object.assign(new Error("META_PHOTO_OWNER_CHANGED_DURING_CANCEL"), {code: "META_PHOTO_OWNER_CHANGED_DURING_CANCEL"})
    if (current === started) this.owners.delete(owner)
  }
}

export class MetaPhotoCancellationError extends Error {
  readonly code: "META_PHOTO_NATIVE_RELEASE_FAILED" | "META_PHOTO_CANCEL_PERSISTENCE_FAILED"
  readonly nativeReleased: boolean
  readonly nativeError: unknown
  readonly persistenceError: unknown

  constructor(native: PromiseSettledResult<unknown>, persistence: PromiseSettledResult<unknown>) {
    const code = native.status === "rejected" ? "META_PHOTO_NATIVE_RELEASE_FAILED" : "META_PHOTO_CANCEL_PERSISTENCE_FAILED"
    super(code)
    this.name = "MetaPhotoCancellationError"
    this.code = code
    this.nativeReleased = native.status === "fulfilled"
    this.nativeError = native.status === "rejected" ? native.reason : undefined
    this.persistenceError = persistence.status === "rejected" ? persistence.reason : undefined
  }
}

function attempt(operation: () => Promise<unknown>): Promise<unknown> {
  try {return Promise.resolve(operation())} catch (error) {return Promise.reject(error)}
}

/** Begin releasing the physical owner before persistence, then wait for both outcomes. */
export async function cancelOwnedMetaPhoto(owner: string, ports: CancellationPorts): Promise<void> {
  const native = attempt(() => ports.cancelNative(owner)).then(value => {
    // This observer cannot turn a confirmed Native release into a cancellation failure.
    try {ports.onNativeReleased?.()} catch { /* Preserve the Native and persistence outcomes. */ }
    return value
  })
  const persistence = attempt(() => ports.cancelCaptures(owner))
  const [nativeResult, persistenceResult] = await Promise.allSettled([native, persistence])
  if (nativeResult.status === "rejected" || persistenceResult.status === "rejected")
    throw new MetaPhotoCancellationError(nativeResult, persistenceResult)
}
