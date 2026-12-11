/**
 * Counts the Map and Set operations a function makes with a string key longer
 * than `limit`, for tests that pin the npm length limits without a clock: V8
 * hashes a string of more than 16383 characters by its length alone, so such
 * keys must not reach a hash container. Taken at the containers themselves (the
 * prototypes), so every Map and Set of the code under test is seen, whoever
 * owns it, and a `new Map(entries)` or `new Set(values)` counts as well.
 */
type Keyed = (this: unknown, key: unknown, ...rest: unknown[]) => unknown;

const METHODS: Array<[object, string[]]> = [
  [Map.prototype, ['get', 'set', 'has', 'delete']],
  [Set.prototype, ['add', 'has', 'delete']],
];

export async function countLongKeyOps<T>(limit: number, fn: () => T | Promise<T>) {
  const work = { longKeyOps: 0 };
  const restore: Array<() => void> = [];
  for (const [prototype, methods] of METHODS) {
    const target = prototype as Record<string, Keyed>;
    for (const method of methods) {
      const real = target[method];
      target[method] = function (key, ...rest) {
        if (typeof key === 'string' && key.length > limit) work.longKeyOps += 1;
        return real.call(this, key, ...rest);
      };
      restore.push(() => {
        target[method] = real;
      });
    }
  }
  try {
    const result = await fn();
    return { result, longKeyOps: work.longKeyOps };
  } finally {
    for (const undo of restore) undo();
  }
}
