/**
 * SignalHub — the phone's current value for every signal it can measure.
 *
 * Providers push values in; readers get a contract `SignalReading`. A reading
 * says why it is unavailable (no permission, glasses off, unsupported, no data
 * yet) instead of silently returning nothing. Listeners hear only real changes,
 * and noisy numbers are debounced per signal so battery and noise level do not
 * spam the backend.
 */
import type {SignalReading, SignalValue} from "../contracts"
import {SCHEMA_VERSION} from "../contracts"
import {SIGNAL_CATALOG, signalById} from "./catalog"

export type UnavailableReason = NonNullable<SignalReading["unavailable_reason"]>

type Stored = {available: true; value: SignalValue; as_of: number} | {available: false; reason: UnavailableReason; as_of: number}

/** Smallest change worth announcing for numeric signals. */
export const NUMERIC_DEBOUNCE: Record<string, number> = {
  "audio.noise_level": 3,
  "glasses.battery": 1,
  "phone.battery": 1,
  "weather.temperature": 0.5,
  "weather.aqi": 5,
}

export type SignalListener = (reading: SignalReading) => void
export type LocationFix = {lat: number; lng: number; accuracy?: number; timestamp: number}
export type LocationListener = (fix: LocationFix) => void
/** A fix must move at least this far before listeners hear about it. */
export const LOCATION_MIN_MOVE_M = 25

export class SignalHub {
  private readonly values = new Map<string, Stored>()
  private readonly listeners = new Set<SignalListener>()
  private readonly locationListeners = new Set<LocationListener>()
  private fix?: LocationFix
  constructor(private readonly now: () => number) {}

  /**
   * Coordinates are not a signal: the backend turns them into place.*, weather.*
   * and geofences. The hub keeps the latest fix for the reporter and the
   * phase-2 backend stand-in.
   */
  setLocation(fix: LocationFix) {
    if (this.fix && distanceM(this.fix, fix) < LOCATION_MIN_MOVE_M) {this.fix = {...this.fix, timestamp: fix.timestamp}; return}
    this.fix = fix
    for (const listener of this.locationListeners) {
      try {listener(fix)} catch { /* One listener cannot break another. */ }
    }
  }
  location(): LocationFix | undefined {return this.fix ? {...this.fix} : undefined}
  onLocation(listener: LocationListener): () => void {
    this.locationListeners.add(listener)
    return () => {this.locationListeners.delete(listener)}
  }

  /** A measured value. Unknown signals are ignored so a stale provider cannot invent a signal. */
  set(signal: string, value: SignalValue, asOf = this.now()) {
    if (!signalById(signal)) return
    const previous = this.values.get(signal)
    if (previous?.available && !changed(signal, previous.value, value)) return
    this.values.set(signal, {available: true, value, as_of: asOf})
    this.emit(signal)
  }
  /** The signal cannot be measured right now, and why. */
  unavailable(signal: string, reason: UnavailableReason, asOf = this.now()) {
    if (!signalById(signal)) return
    const previous = this.values.get(signal)
    if (previous && !previous.available && previous.reason === reason) return
    this.values.set(signal, {available: false, reason, as_of: asOf})
    this.emit(signal)
  }
  /** Contract reading. `permitted` lets the caller apply the reader's own permissions. */
  read(signal: string, permitted = true): SignalReading {
    const stored = this.values.get(signal)
    if (!signalById(signal)) return {schema_version: SCHEMA_VERSION, signal, available: false, unavailable_reason: "not_supported", as_of: this.now()}
    if (!permitted) return {schema_version: SCHEMA_VERSION, signal, available: false, unavailable_reason: "permission_denied", as_of: this.now()}
    if (!stored) return {schema_version: SCHEMA_VERSION, signal, available: false, unavailable_reason: "no_data_yet", as_of: this.now()}
    return stored.available
      ? {schema_version: SCHEMA_VERSION, signal, available: true, value: stored.value, as_of: stored.as_of}
      : {schema_version: SCHEMA_VERSION, signal, available: false, unavailable_reason: stored.reason, as_of: stored.as_of}
  }
  /** Current value or undefined when unavailable. */
  value(signal: string): SignalValue | undefined {
    const stored = this.values.get(signal)
    return stored?.available ? stored.value : undefined
  }
  /** Every signal in the catalog, as readings. */
  readings(): SignalReading[] {return SIGNAL_CATALOG.map(signal => this.read(signal.id))}
  /** Signals that have any stored state. */
  known(): string[] {return [...this.values.keys()]}
  subscribe(listener: SignalListener): () => void {
    this.listeners.add(listener)
    return () => {this.listeners.delete(listener)}
  }
  private emit(signal: string) {
    const reading = this.read(signal)
    for (const listener of this.listeners) {
      try {listener(reading)} catch { /* One listener cannot break another. */ }
    }
  }
}

/** Great-circle distance in metres, good enough for "did the user move". */
export function distanceM(a: {lat: number; lng: number}, b: {lat: number; lng: number}): number {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h))
}

function changed(signal: string, previous: SignalValue, next: SignalValue): boolean {
  if (typeof previous === "number" && typeof next === "number") {
    const threshold = NUMERIC_DEBOUNCE[signal]
    return threshold === undefined ? previous !== next : Math.abs(previous - next) >= threshold
  }
  return previous !== next
}
