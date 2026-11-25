// Device-neutral, JSON-only v0 contract. Authentication belongs to the bound host
// transport; node_id is an identifier, never a permission or an invocation target.
export const PROTOCOL = 'aios.realtime-node/v0';
export const id = x => typeof x === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(x);
export function configuration(value) {
  const c = JSON.parse(JSON.stringify(value));
  if (c.protocol !== PROTOCOL || !id(c.node_id) || !id(c.session_id) ||
      !Number.isSafeInteger(c.revision) || c.revision < 0 || !Array.isArray(c.conditions) || c.conditions.length > 32)
    throw Error('invalid node configuration');
  const seen = new Set();
  for (const r of c.conditions) {
    if (!id(r.id) || seen.has(r.id) || !Number.isSafeInteger(r.version) || r.version < 1 ||
        typeof r.text !== 'string' || !r.text.trim() || r.text.length > 4000 ||
        !['intermediate', 'final'].includes(r.output)) throw Error('invalid node condition');
    seen.add(r.id);
  }
  return c;
}

/** Shared lifecycle shell; compute and transport remain replaceable plugins.
 * One observation in flight, no stale-frame queue. apply/stop invalidate results
 * immediately, then await native drain before replacing conditions/releasing it.
 */
export class RealtimeNode {
  constructor({nodeId, sessionId, processor}) {
    if (!id(nodeId) || !id(sessionId)) throw Error('invalid node binding');
    this.nodeId = nodeId; this.sessionId = sessionId; this.processor = processor;
    this.epoch = 0; this.revision = -1; this.config = null; this.job = null;
    this.changing = false; this.closed = false; this.sequence = 0;
  }
  async describe() {
    if (this.closed) throw Error('node stopped');
    return {...(await this.processor.describe()), protocol: PROTOCOL,
      node_id: this.nodeId, session_id: this.sessionId};
  }
  async apply(value) {
    const c = configuration(value);
    if (this.closed || this.changing || c.node_id !== this.nodeId || c.session_id !== this.sessionId || c.revision <= this.revision)
      throw Error('unavailable or stale node configuration');
    this.processor.validate(c.conditions); // reject incompatible work before invalidation
    this.changing = true; ++this.epoch; this.config = null; this.revision = c.revision;
    this.configurationDrain = (async () => {
      await this.job?.catch(() => {});
      if (this.closed) throw Error('node stopped');
      await this.processor.configure(c.conditions);
      if (this.closed) throw Error('node stopped');
      this.config = c;
      return {protocol: PROTOCOL, node_id: this.nodeId, session_id: this.sessionId, revision: c.revision, state: 'applied'};
    })();
    try {return await this.configurationDrain;} finally {this.changing = false;}
  }
  async observe(frame) {
    if (this.closed || this.changing || !this.config) return {accepted: false, reason: 'unavailable'};
    if (this.job) return {accepted: false, reason: 'busy'};
    if (!id(frame.id) || !id(frame.source) || !Number.isFinite(frame.t_ms)) throw Error('invalid frame reference');
    const epoch = this.epoch, config = this.config, sequence = ++this.sequence;
    const job = Promise.resolve().then(() => this.processor.evaluate(frame, config.conditions));
    this.job = job;
    try {
      const rows = await job;
      if (this.closed || epoch !== this.epoch) return {accepted: false, reason: 'superseded'};
      const seen = new Set();
      for (const r of rows) {
        if (seen.has(r.id) || !config.conditions.some(c => c.id === r.id && c.version === r.version) ||
            !['match', 'clear', 'unknown'].includes(r.state)) throw Error('invalid processor result');
        seen.add(r.id);
      }
      return {protocol: PROTOCOL, node_id: this.nodeId, session_id: this.sessionId,
        revision: config.revision, sequence, accepted: true,
        reports: rows.map(r => ({...r, output: config.conditions.find(c => c.id === r.id).output,
          evidence_frame_ids: [frame.id], event_frame_id: frame.id, source: frame.source, source_t_ms: frame.t_ms}))};
    } finally {if (this.job === job) this.job = null;}
  }
  async stop() {
    this.closed = true; this.config = null; ++this.epoch;
    await this.job?.catch(() => {});
    await this.configurationDrain?.catch(() => {});
    await this.processor.close();
    return {protocol: PROTOCOL, node_id: this.nodeId, session_id: this.sessionId, state: 'stopped'};
  }
}
