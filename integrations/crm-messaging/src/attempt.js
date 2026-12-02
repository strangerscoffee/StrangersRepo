const safeProviderId = /^[A-Za-z0-9_.:-]{1,160}$/;
const slot = "receipt";

const accepted = providerId => ({ status: 200, body: { accepted: true, providerId } });
const failure = status => ({ status, body: { accepted: false } });
const settled = result => {
  if (result?.state === "accepted" && typeof result.providerId === "string" && safeProviderId.test(result.providerId)) {
    return accepted(result.providerId);
  }
  if (result?.state === "rejected") return failure(result.status === 403 ? 403 : 422);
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
  const previous = await storage.get(slot);
  if (previous) return previousResult(previous, digest);

  const send = prepare(item);
  if (typeof send !== "function") return failure(send.status);

  const competing = await storage.transaction(async txn => {
    const existing = await txn.get(slot);
    if (existing) return existing;
    await txn.put(slot, { digest });
    return null;
  });
  if (competing) return previousResult(competing, digest);

  let outcome;
  try { outcome = settled(await send()); }
  catch { outcome = failure(409); }
  // A documented authentication refusal never creates a provider message.
  // Once credentials are fixed, the primary can resume the same item.
  if (outcome.status === 403) await storage.delete(slot);
  else await storage.put(slot, { digest, result: outcome });
  return outcome;
}
