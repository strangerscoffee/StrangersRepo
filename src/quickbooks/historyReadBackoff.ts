import type { Env } from '../http';
import { ProviderError } from './connection';
import { ACTIVE_FEED } from './historyFeedStore';

/** A provider's delay applies to every automatic history reader for this Live company. */
export async function rememberHistoryReadBackoff(env:Env,realm:string,generation:string,error:unknown):Promise<void> {
  if (!(error instanceof ProviderError) || (error.providerStatus!==429 && (error.providerStatus<500 || error.providerStatus>599)) ||
      !Number.isSafeInteger(error.retryAt) || error.retryAt<=Date.now()) return;
  // An unavailable network, an invalid response or a local D1 fault has no provider
  // Retry-After. Those errors stay with the job that received them.
  await env.DB.prepare(`INSERT INTO qb_history_feed_state(realm,generation,retry_at)
    SELECT ?1,?2,?3 WHERE ${ACTIVE_FEED} ON CONFLICT(realm,generation) DO UPDATE SET retry_at=excluded.retry_at
    WHERE excluded.retry_at>qb_history_feed_state.retry_at`).bind(realm,generation,error.retryAt).run();
}

export async function historyReadsPaused(env:Env,realm:string,generation:string):Promise<boolean> {
  const row=await env.DB.prepare('SELECT 1 FROM qb_history_feed_state WHERE realm=? AND generation=? AND retry_at>?')
    .bind(realm,generation,Date.now()).first();
  return !!row;
}
