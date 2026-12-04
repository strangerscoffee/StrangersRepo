const safeProviderId = /^[A-Za-z0-9_.:-]{1,160}$/;
const slot = "receipt";

const accepted = providerId => ({ status: 200, body: { accepted: true, providerId } });
const failure = status => ({ status, body: { accepted: false } });
const settled = result => {
  if (result?.state === "accepted" && typeof result.providerId === "string" && safeProviderId.test(result.providerId)) {
    return accepted(result.providerId);
  }
  if (result?.state === "rejected") {
    if (result.status === 429 && Number.isFinite(result.retryAt)) return { ...failure(429), retryAt: result.retryAt };
    return failure(result.status === 403 ? 403 : 422);
  }
  return failure(409);
};
const previousResult = (previous, digest) => previous.digest === digest && previous.result ? previous.result : failure(409);

async function fingerprint(item) {
  const bytes = new TextEncoder().encode(JSON.stringify(item));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// This storage belongs to one idempotency key. The reservation is durable before
// any IO, so a deploy, timeout or lost reply never opens a second provider attempt.
export async function deliverOnce(storage, item, prepare) {
  const digest = await fingerprint(item);
  const eligible = entry => entry.digest === digest && Number.isFinite(entry.retryAt) && entry.retryAt <= Date.now();
  const previous = await storage.get(slot);
  if (previous && !eligible(previous)) return previousResult(previous, digest);

  const send = prepare(item);
  if (typeof send !== "function") return failure(send.status);

  const competing = await storage.transaction(async txn => {
    const existing = await txn.get(slot);
    if (existing && !eligible(existing)) return existing;
    await txn.put(slot, { digest });
    return null;
  });
  if (competing) return previousResult(competing, digest);

  let outcome;
  try { outcome = settled(await send()); }
  catch { outcome = failure(409); }
  // Providers refuse authentication and quota errors before accepting a message.
  // Keep the content pinned even while the same reviewed item waits to retry.
  const retryAt = outcome.status === 403 ? 0 : outcome.retryAt;
  await storage.put(slot, { digest, result: outcome, ...(retryAt !== undefined ? { retryAt } : {}) });
  return outcome;
}
