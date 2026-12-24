/** The timers as the worker started: evaluated once, before any test file. */
const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  clearImmediate: globalThis.clearImmediate,
};

/** Put back every global timer that is not the real one; returns their names. */
export function restoreRealTimers(): string[] {
  const replaced = Object.entries(real)
    .filter(([name, timer]) => Reflect.get(globalThis, name) !== timer)
    .map(([name]) => name);
  Object.assign(globalThis, real);
  return replaced;
}
