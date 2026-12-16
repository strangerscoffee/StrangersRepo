// This sampler lives only for one authenticated handler, after authorisation
// and schema readiness. Never replace a shared binding or its cached keys.
export function databaseSample() {
  let calls = 0, statements = 0, elapsed = 0, sql = 0, reported = 0, failures = 0;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  function observe<T>(run: () => Promise<T>, size: number, metadata: boolean): Promise<T> {
    calls++;
    statements += size;
    const start = performance.now();
    return run().then(result => {
      elapsed += Math.max(0, performance.now() - start);
      // first() and raw() return customer data directly. Do not examine it.
      if (metadata) {
        try {
          for (const entry of (Array.isArray(result) ? result : [result]) as D1Result[]) {
            const ms = entry.meta?.timings?.sql_duration_ms;
            if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) { reported++; sql += ms; }
          }
        } catch { /* D1 timing metadata is optional. */ }
      }
      return result;
    }, error => {
      elapsed += Math.max(0, performance.now() - start);
      failures++;
      throw error;
    });
  }

  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
        if (key === "first" || key === "raw" || key === "all" || key === "run") {
          return (...args: unknown[]) => observe(() => Reflect.apply(target[key], target, args), 1, key === "run" || key === "all");
        }
        return Reflect.get(target, key, target);
      },
    });
    originals.set(proxy, statement);
    return proxy;
  }

  return {
    instrument<T extends { DB: D1Database }>(env: T): T {
      try {
        const DB = new Proxy(env.DB, {
          get(target, key) {
            if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
            if (key === "batch") return (batch: D1PreparedStatement[]) => {
              const native = batch.map(statement => originals.get(statement) || statement);
              return observe(() => target.batch(native), native.length, true);
            };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return { ...env, DB };
      } catch { return env; }
    },
    // Several DB calls can overlap. Their summed elapsed time is not wall time.
    values: () => calls ? [calls, statements, elapsed, reported, sql, failures] : [],
  };
}
