// QuickBooks SELECT pages can exceed the response budget even when MAXRESULTS is modest.
// Keep the offset fixed until a complete response has been validated.
export async function readSizedHistoryPage<T>(requested: number, read: (limit: number) => Promise<T>) {
  let limit = requested;
  for (;;) {
    try { return {page: await read(limit), limit}; }
    catch (error) {
      if (limit <= 1 || !(error instanceof Error) || !('code' in error) || error.code !== 'quickbooks_read_too_large') throw error;
      limit = Math.max(1, Math.floor(limit / 2));
    }
  }
}
