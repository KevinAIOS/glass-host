/** QuickJS native globals can be read-only. Give the application a scoped global
 * view instead of trying to overwrite the native __dispatch binding. The real
 * global still receives SDK callbacks so the native polyfill can invoke them. */
export function miniappSessionSource(sessionId: string, source: string): string {
  return `;((nativeGlobal) => {
    const dispatch = nativeGlobal.__dispatch;
    const scopedDispatch = function(iface, method, json) {
      if (iface === "__bridge" && method === "send") {
        const args = JSON.parse(json);
        const values = Array.isArray(args) ? args : args.args;
        if (values && typeof values[0] === "string") {
          const envelope = JSON.parse(values[0]);
          envelope.aiosSessionId = ${JSON.stringify(sessionId)};
          values[0] = JSON.stringify(envelope);
          json = JSON.stringify(args);
        }
      }
      return dispatch(iface, method, json);
    };
    const scoped = new Proxy(Object.create(null), {
      get: function(_, key) { return key === "__dispatch" ? scopedDispatch : nativeGlobal[key]; },
      set: function(_, key, value) { nativeGlobal[key] = value; return true; },
      has: function(_, key) { return key in nativeGlobal; },
      ownKeys: function() { return Reflect.ownKeys(nativeGlobal); },
      getOwnPropertyDescriptor: function(target, key) {
        const local = Object.getOwnPropertyDescriptor(target, key);
        if (local && !local.configurable) return local;
        const descriptor = Object.getOwnPropertyDescriptor(nativeGlobal, key);
        return descriptor ? Object.assign({}, descriptor, {configurable: true}) : undefined;
      },
      defineProperty: function(target, key, descriptor) {
        Object.defineProperty(nativeGlobal, key, descriptor);
        if (!descriptor.configurable) Object.defineProperty(target, key, descriptor);
        return true;
      },
      deleteProperty: function(_, key) { return Reflect.deleteProperty(nativeGlobal, key); }
    });
    (function(globalThis) {
${source}
    }).call(scoped, scoped);
  })(globalThis);\n`
}
