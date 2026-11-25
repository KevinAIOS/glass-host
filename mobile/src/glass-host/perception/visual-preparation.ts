import type {UtteranceLock} from "../runtime-focus"
import {PerceptionBus, type PerceptionFrame} from "./bus"
import {classifyVisualPreparationIntent} from "./visual-preparation-intent"

export type VisualPreparationScope = Readonly<{lock: UtteranceLock; generation: number}>
export type VisualPreparationKind = "look" | "watch"
export type VisualPreparationSnapshot = Readonly<{
  scope: VisualPreparationScope
  kind: VisualPreparationKind
  text: string
  startedAt: number
  submitted: boolean
  frame?: PerceptionFrame
}> | null

export interface VisualPreparationPorts {
  bus: PerceptionBus
  now(): number
  capabilities(): Promise<{connected: boolean; camera: boolean; simultaneousAudioVideo: boolean; deviceId: string}>
  /** The same account, connection generation and Activity still own this instruction. */
  current(scope: VisualPreparationScope, submitted: boolean): boolean
  /** Includes every existing realtime Experience; the host owns the formal conversion handoff. */
  hasRealtimeExperience(scope: VisualPreparationScope): boolean
  /** Optional camera-free DAT session preparation during a routed local speech partial. */
  prepareDeviceSession?(owner: string): Promise<boolean>
  releaseDeviceSession?(owner: string): Promise<void>
}

type SessionPreparation = {scope: VisualPreparationScope; owner: string; released: boolean; deviceId?: string; checking?: boolean}

type Preparation = {
  scope: VisualPreparationScope
  kind: VisualPreparationKind
  text: string
  startedAt: number
  submitted: boolean
  frame?: PerceptionFrame
  deviceId?: string
  checking: boolean
  remove?: () => void
}

const sameScope = (a: VisualPreparationScope, b: VisualPreparationScope) => a.lock === b.lock && a.generation === b.generation
const PREVIEW_INTERVAL_MS = 1000

/**
 * Local, bounded visual preparation. It only subscribes to the existing camera
 * bus; it never starts a microphone, submits model input or creates an Activity.
 * The instruction's owner explicitly finishes it, after the original Runtime
 * subscriber has attached or the whole instruction has really ended.
 */
export class VisualPreparation {
  private preparation?: Preparation
  private session?: SessionPreparation
  private snapshot: VisualPreparationSnapshot = null
  private listeners = new Set<() => void>()
  // ASR callbacks may arrive after delivery/handoff. A finished request must not
  // recreate its demand; weak keys keep completed utterances out of host memory.
  private finished = new WeakMap<UtteranceLock, number>()

  constructor(private readonly ports: VisualPreparationPorts) {}

  readonly getSnapshot = (): VisualPreparationSnapshot => this.snapshot
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {this.listeners.delete(listener)}
  }

  /** Synchronous: neither the user submission nor ASR waits for device readiness. */
  observe(scope: VisualPreparationScope, text: string): void {
    if (this.finished.get(scope.lock) === scope.generation) return
    const previous = this.preparation
    const kind = classifyVisualPreparationIntent(text)
    if (this.session && !sameScope(this.session.scope, scope)) this.releaseSession(this.session)
    if (previous?.submitted) {
      // A late partial must not rewrite an accepted final or end its Agent loop.
      if (sameScope(previous.scope, scope)) return
      if (this.allowed(previous)) {
        // Only a current, explicitly visual new instruction replaces local
        // preparation. Its old Agent continues; nonvisual partials do nothing.
        if (!kind || !this.current(scope, false) || (kind === "watch" && this.realtime(scope))) return
        this.finish(previous.scope)
      } else this.release(previous)
    }
    if (previous && !previous.submitted && !sameScope(previous.scope, scope)) this.release(previous)
    // Local partials can prepare a connection before a visual keyword arrives.
    // No Bus subscriber, camera, model call or preview card is created here.
    if (!kind && this.current(scope, false)) this.prepareSession(scope)
    if (!kind || !this.current(scope, false) || (kind === "watch" && this.realtime(scope))) {
      if (this.preparation && sameScope(this.preparation.scope, scope)) this.release(this.preparation)
      return
    }
    let entry = this.preparation
    if (entry && !sameScope(entry.scope, scope)) {this.release(entry); entry = undefined}
    if (!entry) {
      entry = {scope, kind, text: text.trim(), startedAt: this.ports.now(), submitted: false, checking: false}
      this.preparation = entry
      this.publish(entry)
    } else if (entry.text !== text.trim() || entry.kind !== kind) {
      entry.text = text.trim()
      entry.kind = kind
      this.publish(entry)
      // Updating the existing Bus entry keeps its camera demand continuous.
      if (entry.remove) this.attach(entry)
    }
    if (!entry.remove) this.check(entry)
  }

  markSubmitted(scope: VisualPreparationScope): void {
    const entry = this.preparation
    if (!entry || !sameScope(entry.scope, scope)) {this.finishSession(scope); return}
    if (entry.submitted) return
    entry.submitted = true
    this.publish(entry)
  }

  /** Call for account, device, permission, Activity or connection changes. */
  reconcile(deviceChanged = false): void {
    if (this.session) {
      if (!this.sessionCurrent(this.session)) this.releaseSession(this.session)
      else if (deviceChanged) this.checkSession(this.session)
    }
    const entry = this.preparation
    if (!entry) return
    if (!this.allowed(entry)) {this.release(entry); return}
    if (deviceChanged || !entry.remove) this.check(entry)
  }

  /** End only this request after delivery, terminal result or formal camera handoff. */
  finish(scope: VisualPreparationScope): void {
    this.finishSession(scope)
    this.finished.set(scope.lock, scope.generation)
    const entry = this.preparation
    if (entry && sameScope(entry.scope, scope)) this.release(entry)
  }

  close(): void {
    if (this.session) this.releaseSession(this.session)
    if (this.preparation) this.release(this.preparation)
  }

  private current(scope: VisualPreparationScope, submitted: boolean): boolean {
    try {return this.ports.current(scope, submitted)} catch {return false}
  }
  private realtime(scope: VisualPreparationScope): boolean {
    try {return this.ports.hasRealtimeExperience(scope)} catch {return true}
  }
  private allowed(entry: Preparation): boolean {
    return this.current(entry.scope, entry.submitted) && (entry.kind !== "watch" || !this.realtime(entry.scope))
  }

  private prepareSession(scope: VisualPreparationScope): void {
    if (!this.ports.prepareDeviceSession || !this.ports.releaseDeviceSession) return
    if (this.session && sameScope(this.session.scope, scope)) return
    if (this.session) this.releaseSession(this.session)
    if (this.ports.bus.wantsVideo()) return
    const entry: SessionPreparation = {scope, owner: `visual-session:${scope.generation}:${scope.lock.id}`, released: false}
    this.session = entry
    void Promise.resolve().then(() => this.ports.capabilities()).then(caps => {
      if (entry.released || this.session !== entry) return false
      if (!this.current(scope, false) || !caps.connected || !caps.camera || !caps.simultaneousAudioVideo ||
          !caps.deviceId || this.ports.bus.wantsVideo()) return false
      entry.deviceId = caps.deviceId
      return this.ports.prepareDeviceSession!(entry.owner)
    }).then(prepared => {
      if (!prepared || !this.sessionCurrent(entry)) this.releaseSession(entry)
    }).catch(() => this.releaseSession(entry))
  }

  private finishSession(scope: VisualPreparationScope): void {
    if (this.session && sameScope(this.session.scope, scope)) this.releaseSession(this.session)
  }

  private checkSession(entry: SessionPreparation): void {
    if (entry.checking) return
    entry.checking = true
    void Promise.resolve().then(() => this.ports.capabilities()).then(caps => {
      if (entry.released || this.session !== entry) return
      if (!this.sessionCurrent(entry) || !caps.connected || !caps.camera || !caps.simultaneousAudioVideo ||
          !caps.deviceId || (entry.deviceId !== undefined && entry.deviceId !== caps.deviceId)) this.releaseSession(entry)
    }).catch(() => this.releaseSession(entry)).finally(() => {entry.checking = false})
  }

  private sessionCurrent(entry: SessionPreparation): boolean {
    const visual = this.preparation
    return this.current(entry.scope, !!visual?.submitted && sameScope(visual.scope, entry.scope))
  }

  private releaseSession(entry: SessionPreparation): void {
    if (this.session === entry) this.session = undefined
    if (entry.released) return
    entry.released = true
    try {void this.ports.releaseDeviceSession?.(entry.owner).catch(() => undefined)} catch { /* Speech never waits for session cleanup. */ }
  }

  private check(entry: Preparation): void {
    if (entry.checking || this.preparation !== entry) return
    entry.checking = true
    // A rejected/synchronous capabilities call cannot leak out into voice input.
    void Promise.resolve().then(() => this.ports.capabilities()).then(caps => {
      if (this.preparation !== entry) return
      if (!this.allowed(entry) || !caps.connected || !caps.camera || !caps.simultaneousAudioVideo || !caps.deviceId ||
          (entry.deviceId !== undefined && entry.deviceId !== caps.deviceId)) {
        this.release(entry)
        return
      }
      entry.deviceId = caps.deviceId
      if (!entry.remove) this.attach(entry)
    }).catch(() => {
      if (this.preparation === entry) this.release(entry)
    }).finally(() => {entry.checking = false})
  }

  private attach(entry: Preparation): void {
    entry.remove = this.ports.bus.subscribe({
      id: `visual-preparation:${entry.scope.generation}:${entry.scope.lock.id}`,
      video: {
        rule: {interval_ms: PREVIEW_INTERVAL_MS, min_period_ms: PREVIEW_INTERVAL_MS},
        temporary: entry.kind === "look",
        frame: frame => {
          if (this.preparation !== entry) return false
          if (!this.allowed(entry)) {this.release(entry); return false}
          // Preparation cannot relabel stale or unknown-device media as new input.
          const capturedAt = frame.captureLowerBoundMs ?? frame.monotonicMs
          const age = this.ports.now() - capturedAt
          if (!Number.isFinite(age) || age < 0 || age > PREVIEW_INTERVAL_MS || frame.deviceId !== entry.deviceId) return false
          entry.frame = frame
          this.publish(entry)
          return true
        },
      },
    })
  }

  private publish(entry: Preparation): void {
    this.snapshot = Object.freeze({scope: entry.scope, kind: entry.kind, text: entry.text, startedAt: entry.startedAt,
      submitted: entry.submitted, ...(entry.frame ? {frame: entry.frame} : {})})
    this.notify()
  }
  private release(entry: Preparation): void {
    if (this.preparation !== entry) return
    this.preparation = undefined
    entry.remove?.()
    entry.remove = undefined
    this.snapshot = null
    this.finishSession(entry.scope)
    this.notify()
  }
  private notify(): void {
    for (const listener of this.listeners) {
      try {listener()} catch { /* A preview observer must never affect voice/camera owners. */ }
    }
  }
}
