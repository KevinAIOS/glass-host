/** Compatibility stays inside the Host; public application bundles use AIOS names. */
export const AIOS_BACKGROUND_BRIDGE = `
(function(g) {
  Object.defineProperty(g, "__mentraInitCallback", {
    configurable: true,
    get: function() { return g.__aiosInitCallback; },
    set: function(value) { g.__aiosInitCallback = value; }
  });
  Object.defineProperty(g, "__mentraDeliverBridgeRaw", {
    configurable: true,
    get: function() { return g.__aiosDeliverBridgeRaw; },
    set: function(value) { g.__aiosDeliverBridgeRaw = value; }
  });
})(globalThis);
`

export const AIOS_UI_BRIDGE = `
(function(w) {
  w.AIOSGlass = w.MentraOS;
  var legacy = w.mentra;
  if (!legacy) return;
  if (!w.aios) w.aios = {
    send: function(c, p) { return legacy.send(c, p); },
    on: function(c, fn) { return legacy.on(c, fn); },
    onOpen: function(fn) { return legacy.onOpen(fn); },
    onClose: function(fn) { return legacy.onClose(fn); },
    ready: function() { return legacy.ready(); },
    request: function(c, p, opts) {
      return legacy.request(c, p, opts).catch(function(error) {
        if (error.name === "MentraRpcError") error.name = "AiosRpcError";
        if (error.name === "MentraRpcTimeoutError") error.name = "AiosRpcTimeoutError";
        throw error;
      });
    }
  };
  if (typeof w.dispatchEvent === "function") w.dispatchEvent(new Event("aios:host-ready"));
})(window);
true;
`
