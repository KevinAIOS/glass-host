import type {Layer2Native} from "./layer2"

export type ReleasableLayer2Native = Layer2Native & {release?(): Promise<unknown>}
export type Layer2NativeLeaseTrace = {
  owner: string
  leaseId: number
  stage: "acquire" | "job.start" | "job.end" | "release.begin" | "release.complete" | "release.error"
  jobId?: number
  operation?: "status" | "setConditions" | "stageFile" | "score"
  status?: "ok" | "error"
  pending?: number
}
let nextLeaseId = 0
export type Layer2NativeLease = {
  readonly owner: string
  readonly native: Layer2Native
  /** Close admission, drain accepted native work, then release. Failure is fail-closed. */
  release(): Promise<void>
}

/** One manager per native singleton, shared by all Host controllers.
 * Busy ownership fails immediately instead of queuing stale frames/configs. */
export class Layer2NativeLeaseManager {
  private held: Layer2NativeLease | null = null
  constructor(private readonly raw: ReleasableLayer2Native, private readonly trace?: (event: Layer2NativeLeaseTrace) => void) {}
  get owner(): string | null {return this.held?.owner ?? null}

  acquire(owner: string): Layer2NativeLease {
    if (!owner || this.held) throw new Error("LAYER2_NATIVE_BUSY")
    const leaseId = ++nextLeaseId
    let nextJobId = 0
    // Diagnostic callbacks run on the caller/completion path and must be cheap.
    // No added async waits or queues; callback failure cannot change ownership.
    const emit = (detail: Omit<Layer2NativeLeaseTrace, "owner" | "leaseId">) => {
      try {this.trace?.({owner, leaseId, ...detail})} catch {}
    }
    let accepting = true
    let releaseJob: Promise<void> | undefined
    const pending = new Set<Promise<unknown>>()
    const invoke = <T>(operation: Layer2NativeLeaseTrace["operation"], call: () => Promise<T>): Promise<T> => {
      if (!accepting || this.held !== lease) return Promise.reject(new Error("LAYER2_NATIVE_LEASE_CLOSED"))
      const jobId = ++nextJobId
      emit({stage: "job.start", jobId, operation})
      let job: Promise<T>
      try {job = Promise.resolve(call())} catch (error) {job = Promise.reject(error)}
      pending.add(job)
      const end = (status: "ok" | "error") => {
        pending.delete(job)
        emit({stage: "job.end", jobId, operation, status})
      }
      void job.then(() => end("ok"), () => end("error"))
      return job
    }
    const lease: Layer2NativeLease = {
      owner,
      native: {
        status: () => invoke("status", () => this.raw.status()),
        setConditions: conditions => invoke("setConditions", () => this.raw.setConditions(conditions)),
        stageFile: uri => invoke("stageFile", () => this.raw.stageFile(uri)),
        score: id => invoke("score", () => this.raw.score(id)),
      },
      release: () => {
        if (releaseJob) return releaseJob
        accepting = false
        emit({stage: "release.begin", pending: pending.size})
        releaseJob = (async () => {
          await Promise.allSettled([...pending])
          try {await this.raw.release?.()} catch (error) {
            emit({stage: "release.error"})
            throw error
          }
          if (this.held === lease) this.held = null
          emit({stage: "release.complete", pending: pending.size})
        })()
        return releaseJob
      },
    }
    this.held = lease
    emit({stage: "acquire"})
    return lease
  }
}
