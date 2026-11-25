// Adapter to the EXISTING Layer2Native port, not a new inference implementation.
// acquire() must stop admissions AND await old native calls before handing over
// the process-global engine. Merely calling old Layer2Controller.stop is unsafe.
export function mobileClipProcessor({acquire, resolveFrame}) {
  let lease;
  async function owned() {
    if (!lease) {
      lease = await acquire();
      if (!lease?.exclusive || !lease.native || typeof lease.release !== 'function') throw Error('exclusive native ownership required');
    }
    return lease.native;
  }
  return {
    async describe() {
      const native = await owned(), status = await native.status();
      return {available: status.available, reason: status.reason, implementation: 'mobileclip-layer2',
        inputs: ['image/jpeg'], outputs: ['match', 'clear', 'unknown'],
        condition_format: 'mobileclip.phrases-z/v0', max_conditions: 32,
        history: false, max_in_flight: 1, model_version: status.version};
    },
    validate(conditions) {
      for (const c of conditions) {
        const p = c.implementation;
        if (p?.kind !== 'mobileclip.phrases-z/v0' || !Array.isArray(p.phrases_en) ||
            !p.phrases_en.length || p.phrases_en.length > 8 ||
            p.phrases_en.some(x => typeof x !== 'string' || !x.trim() || x.length > 512) ||
            !Number.isFinite(p.threshold_z)) throw Error('unsupported MobileCLIP condition');
      }
    },
    async configure(conditions) {
      const native = await owned();
      if (!(await native.status()).available) throw Error('MobileCLIP assets unavailable');
      await native.setConditions(conditions.map(c => ({key: c.id, phrases_en: c.implementation.phrases_en})));
    },
    async evaluate(frame, conditions) {
      const native = await owned();
      // Resolve using the host's authorized media map, never a remote supplied URL.
      const uri = await resolveFrame(frame);
      const stage = await native.stageFile(uri);
      const scores = await native.score(stage);
      return conditions.map(c => {
        const rows = scores.filter(s => s.key === c.id), score = rows.length === 1 ? rows[0].z : NaN;
        return {id: c.id, version: c.version,
          state: !Number.isFinite(score) ? 'unknown' : score >= c.implementation.threshold_z ? 'match' : 'clear',
          ...(Number.isFinite(score) ? {score_z: score} : {})};
      });
    },
    async close() {if (lease) {const old = lease; lease = null; await old.release();}},
  };
}
