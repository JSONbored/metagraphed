/** One answer for every caller of an expensive read, held for a short time.
 * Callers that arrive while it runs share it. An empty or failed read is
 * asked again rather than held. */
export function heldRead<Key, Value>(
  load: (key: Key) => Promise<Value>,
  heldMs: number,
  now: () => number = Date.now,
) {
  const held = new Map<Key, { until: number; value: Promise<Value> }>();
  return (key: Key): Promise<Value> => {
    const current = held.get(key);
    if (current && current.until > now()) return current.value;
    const value = load(key);
    held.set(key, { until: now() + heldMs, value });
    const drop = () => {
      if (held.get(key)?.value === value) held.delete(key);
    };
    value.then((answer) => {
      if (answer === null) drop();
    }, drop);
    return value;
  };
}
