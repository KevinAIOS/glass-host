export interface RestreamDestination {
  url: string
  name?: string
}

/** Caller-facing shape: either a bare URL string or the full object. */
export type RestreamDestinationInput = string | RestreamDestination

export interface ProvisionResult {
  liveInputId: string
  rtmpUrl: string
  srtUrl?: string
  hlsUrl: string
  dashUrl: string
  webrtcUrl?: string
  webrtcPublishUrl?: string
}

export interface CloudflareStatus {
  isConnected: boolean
  state?: string | null
  connectedAt?: string
  lastSeenAt?: string
  reason?: string
}

export interface ManagedStreamServices {
  provisionManagedStream(destinations?: RestreamDestinationInput[]): Promise<ProvisionResult>
  getManagedStreamStatus(id: string): Promise<CloudflareStatus>
  teardownManagedStream(id: string): Promise<void>
}
