export type X3AudioPeer = {name: string; address: string; hfpConnected: boolean; a2dpConnected: boolean}
export type X3AudioBinding = {deviceId: string; nativeId: string; peer: X3AudioPeer}
export type X3AudioContext = {selected: boolean; deviceId?: string; nativeId?: string; name?: string; connected: boolean; session?: unknown; permitted: boolean}
export type X3AudioAssociation = "associated" | "selection-required" | "not-found" | "hfp-disconnected"
/** Bonded inventory includes every Bluetooth accessory; only RayNeo X3 peers are candidates. */
export const isX3AudioPeer = (peer: X3AudioPeer) => /(?:ray[\s_-]*neo|雷鸟)[\s_-]*x3[\s_-]*pro(?:$|[\s_-])/i.test(peer.name)
const deviceSuffix = (name?: string) => name?.match(/(?:AIOS[\s_-]*X3|X3[\s_-]*Pro)[\s_-]+([a-z0-9]{4,})$/i)?.[1].toLowerCase()
export interface X3AudioPorts {
  context(): X3AudioContext
  load(): X3AudioBinding | undefined
  save(value: X3AudioBinding): void
  peers(): Promise<X3AudioPeer[]>
  configure(enabled: boolean, address: string | null, name: string | null): void
  snapshot(): Record<string, unknown>
}
const address = (value: string) => /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(value) && !/^(00:){5}00$/.test(value)
/** No scan or capture. Association belongs to explicit device pairing, then synchronous routing reads.
 * Enumeration waits only for Android's bonded/profile inventory; native owns bounded SCO startup.
 */
export class X3AudioRoute {
  private configuredKey = ""
  private configuredSession: unknown
  private listeners = new Set<() => void>()
  constructor(private ports: X3AudioPorts) {}
  subscribe(fn: () => void) {this.listeners.add(fn); return () => {this.listeners.delete(fn)}}
  peers() {return this.ports.peers()}
  selectionTarget() {
    const context = this.ports.context()
    return context.selected && context.connected ? {deviceId: context.deviceId, nativeId: context.nativeId, session: context.session} : null
  }
  /** Reuse the existing binding/native path. Only pairing waits for the bonded
   * inventory; normal capture/playback/reconcile never calls this method.
   * A single RayNeo X3 peer is the default for a one-X3 setup. An advertised
   * suffix selects the exact pair when present; multiple matches ask the user.
   */
  async autoAssociate(currentSelection: () => boolean = () => true): Promise<X3AudioAssociation> {
    const initial = {...this.ports.context()}
    if (!currentSelection() || !initial.selected || !initial.connected || !initial.permitted || !initial.deviceId || !initial.nativeId)
      throw new Error("X3_AUDIO_DEVICE_NOT_READY")
    if (this.configured()) return "associated"
    const peers = await this.ports.peers(), current = this.ports.context()
    if (!currentSelection() || current.session !== initial.session || current.deviceId !== initial.deviceId || current.nativeId !== initial.nativeId ||
        !current.selected || !current.connected || !current.permitted) throw new Error("X3_AUDIO_DEVICE_CHANGED")
    const saved = this.binding(current)
    let selected = saved && peers.find(peer => peer.address.toUpperCase() === saved.peer.address.toUpperCase())
    if (saved && !selected) return "not-found"
    if (!selected) {
      const candidates = peers.filter(peer => address(peer.address) && isX3AudioPeer(peer))
      const suffix = deviceSuffix(initial.name)
      const matching = suffix ? candidates.filter(peer => deviceSuffix(peer.name) === suffix) : candidates
      if (!matching.length) return "not-found"
      const connected = matching.filter(peer => peer.hfpConnected)
      if (!connected.length) return "hfp-disconnected"
      if (connected.length !== 1) return "selection-required"
      selected = connected[0]
    }
    if (!selected.hfpConnected) return "hfp-disconnected"
    this.selectFromPeers(initial, selected, peers, currentSelection)
    return "associated"
  }
  private binding(context = this.ports.context()) {
    const binding = this.ports.load()
    return context.selected && context.connected && context.permitted && binding &&
      binding.deviceId === context.deviceId && binding.nativeId === context.nativeId &&
      binding.peer && typeof binding.peer.address === "string" && typeof binding.peer.name === "string" &&
      address(binding.peer.address) && binding.peer.name.trim() ? binding : undefined
  }
  async select(peer: X3AudioPeer, currentSelection: () => boolean = () => true): Promise<void> {
    const initial = {...this.ports.context()}
    if (!currentSelection() || !initial.selected || !initial.connected || !initial.permitted || !initial.deviceId || !initial.nativeId)
      throw new Error("X3_AUDIO_DEVICE_NOT_READY")
    const peers = await this.ports.peers()
    this.selectFromPeers(initial, peer, peers, currentSelection)
  }
  private selectFromPeers(initial: X3AudioContext, peer: X3AudioPeer, peers: X3AudioPeer[], currentSelection: () => boolean) {
    const current = this.ports.context()
    if (!currentSelection() || current.session !== initial.session || current.deviceId !== initial.deviceId || current.nativeId !== initial.nativeId ||
        !current.selected || !current.connected || !current.permitted) throw new Error("X3_AUDIO_DEVICE_CHANGED")
    const found = peers.find(candidate => candidate.address.toUpperCase() === peer.address.toUpperCase())
    if (!found || !address(found.address) || !found.name.trim() || !found.hfpConnected)
      throw new Error("请先在雷鸟AR眼镜App连接这副眼镜的通话音频")
    this.ports.save({deviceId: initial.deviceId, nativeId: initial.nativeId,
      peer: {...found, address: found.address.toUpperCase()}})
    this.reconcile()
  }
  reconcile() {
    const context = this.ports.context(), binding = this.binding(context)
    const key = binding ? JSON.stringify([binding.deviceId, binding.nativeId, binding.peer.address, binding.peer.name]) : ""
    const native = this.ports.snapshot()
    if (!key && !this.configuredKey && !(native.enabled === true && native.strictTarget === true)) return
    if (context.session === this.configuredSession && key === this.configuredKey && (!key || (native.enabled === true && native.strictTarget === true && native.targetAddress === binding?.peer.address))) return
    const changedSession = !!this.configuredKey && context.session !== this.configuredSession
    this.configuredKey = ""
    this.configuredSession = undefined
    for (const listener of this.listeners) listener()
    if (context.selected) {
      if (changedSession) this.ports.configure(false, null, null)
      this.ports.configure(!!binding, binding?.peer.address ?? null, binding?.peer.name ?? null)
    }
    this.configuredKey = key
    this.configuredSession = context.session
  }
  private isConfigured(state: Record<string, unknown>, context: X3AudioContext): boolean {
    const binding = this.binding(context)
    return !!binding && this.configuredSession === context.session && !!this.configuredKey && state.enabled === true && state.strictTarget === true &&
      state.targetAddress === binding.peer.address
  }
  private isVerified(state: Record<string, unknown>, context: X3AudioContext): boolean {
    return this.isConfigured(state, context) && state.state === "recording" && state.route === "glasses_sco" && state.routeIdentityVerified === true
  }
  configured(): boolean {
    return this.isConfigured(this.ports.snapshot(), this.ports.context())
  }
  verified(): boolean {
    return this.isVerified(this.ports.snapshot(), this.ports.context())
  }
  /** One native read per decision; never cache a route snapshot across PCM events. */
  inputToken(event?: {audioTargetAddress?: unknown; audioGeneration?: unknown}): string | null {
    const state = this.ports.snapshot(), context = this.ports.context()
    if (!this.isVerified(state, context) || typeof state.generation !== "number") return null
    if (event && (event.audioTargetAddress !== state.targetAddress || event.audioGeneration !== state.generation)) return null
    return `${state.targetAddress}:${state.generation}`
  }
  acceptsPcm(event: {audioTargetAddress?: unknown; audioGeneration?: unknown}): boolean {
    return this.inputToken(event) !== null
  }
}
