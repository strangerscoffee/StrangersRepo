/** D1 can wrap the storage message in a generic D1_ERROR or a session verification error. */
export function d1CapacityLimit(error: unknown): "cpu" | "memory" | "queue" | "storage_timeout" | undefined {
  for (let depth = 0; error && depth < 4; depth++) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\bD1 DB exceeded its CPU time limit and was reset\b/i.test(message)) return "cpu";
    if (/\bD1 DB's isolate exceeded its memory limit and was reset\b/i.test(message)) return "memory";
    if (/\b(?:D1 DB is overloaded|D1_ERROR: overloaded)\b/i.test(message)) return "queue";
    if (/\bD1 DB storage operation exceeded timeout which caused object to be reset\b/i.test(message)) return "storage_timeout";
    error = error instanceof Error ? error.cause : undefined;
  }
}

/** A connection blip can recover immediately. Repeating work that exhausted D1 adds pressure. */
export function isTransient(e: unknown): boolean {
  return !d1CapacityLimit(e) && /network connection lost|connection reset|storage caused object to be reset|object to be reset|D1_ERROR: internal|timed? ?out|Durable Object reset|try again/i.test(String((e as Error)?.message || e));
}
